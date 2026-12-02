import * as puppeteer from 'puppeteer';
import * as url from 'url';
import * as sharp from 'sharp';

import { Config } from './config';

// ===== Type Definitions =====
// SerializedResponse: HTTP status and HTML content returned from serialize()
type SerializedResponse = {
  status: number; content: string;
};

// ViewportDimensions: Width and height in pixels for page rendering
type ViewportDimensions = {
  width: number; height: number;
};




// User agent string for mobile device emulation (Pixel 2 XL Android)
// Used when rendereing pages in mobile viewport to ensure mobile-optimized content loads
const MOBILE_USERAGENT =
  'Mozilla/5.0 (Linux; Android 8.0.0; Pixel 2 XL Build/OPD1.170816.004) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/68.0.3440.75 Mobile Safari/537.36';






// ===== Renderer Class =====
// Wraps Puppeteer's Headless Chrome API to provide high-level rendering methods
// Responsibilities:
//   - serialize(): Render page and return HTML content (for SEO/bot rendering)
//   - screenshot(): Render page and return JPEG image (for visual snapshots)
//   - spritesheetScreenshot(): Capture sequential frames and stitch into PNG spritesheet (for ROKU animation)
//
// Design: Reuses single Puppeteer browser instance across all rendering operations.
// Efficiency: Page creation/destruction is expensive; we minimize this where possible.
export class Renderer {
  private browser: puppeteer.Browser;
  private config: Config;

  constructor(browser: puppeteer.Browser, config: Config) {
    this.browser = browser;
    this.config = config;
  }

  // ===== serialize() =====
  // Purpose: Render HTML page and return serialized DOM content
  // Use case: Provides rendered HTML to search engines and bots that don't execute JavaScript
  // Returns: HTTP status code and serialized HTML content
  //
  // Flow:
  //   1. Create Puppeteer page and set viewport
  //   2. Navigate to URL and wait for network idle
  //   3. Strip scripts/imports to freeze DOM (prevent continued loading)
  //   4. Extract serialized HTML
  //   5. Close page and return
  async serialize(requestUrl: string, isMobile: boolean):
    Promise<SerializedResponse> {
    // Helper: Strip executable scripts and import statements from page
    // This prevents continued resource loading after render completes
    // Executed in page context via page.evaluate()
    function stripPage() {
      const elements = document.querySelectorAll('script:not([type]), script[type*="javascript"], link[rel=import]');
      for (const e of Array.from(elements)) {
        e.remove();
      }
    }

    // Helper: Inject <base> tag to establish resource resolution context
    // Allows relative URLs to resolve correctly during rendering verification
    // Does not affect serialized output, but ensures render quality assessment
    function injectBaseHref(origin: string) {
      const base = document.createElement('base');
      base.setAttribute('href', origin);

      const bases = document.head.querySelectorAll('base');
      if (bases.length) {
        const existingBase = bases[0].getAttribute('href') || '';
        if (existingBase.startsWith('/')) {
          bases[0].setAttribute('href', origin + existingBase);
        }
      } else {
        document.head.insertAdjacentElement('afterbegin', base);
      }
    }

    // Create new page in browser context
    const page = await this.browser.newPage();

    // Set viewport dimensions - critical for responsive design rendering
    // Note: Setting viewport may trigger page reload
    await page.setViewport({ width: this.config.width, height: this.config.height, isMobile });

    // Set mobile user agent if requested
    if (isMobile) {
      page.setUserAgent(MOBILE_USERAGENT);
    }

    // Enable Web Components polyfills: Custom Elements, Shady DOM, Shady CSS
    // These run BEFORE page navigation and affect how the page renders
    page.evaluateOnNewDocument('customElements.forcePolyfill = true');
    page.evaluateOnNewDocument('ShadyDOM = {force: true}');
    page.evaluateOnNewDocument('ShadyCSS = {shimcssproperties: true}');

    // Capture main frame response - used for HTTP status code
    // On timeout, we return partial response (what rendered before timeout)
    let response: puppeteer.Response | null = null;
    page.addListener('response', (r: puppeteer.Response) => {
      if (!response) {
        response = r;
      }
    });

    // Navigate to URL and wait for network idle (no pending requests)
    // Timeout is configurable; default 10 seconds (see config.ts)
    try {
      response = await page.goto(
        requestUrl, { timeout: this.config.timeout, waitUntil: 'networkidle0' });
    } catch (e) {
      console.error(e);
    }

    // Handle missing response (should only occur for about:blank pages)
    if (!response) {
      console.error('response does not exist');
      await page.close();
      return { status: 400, content: '' };
    }

    // Security check: Block access to Google Cloud metadata service
    // Prevents rendering attacks that try to steal instance credentials
    if (response.headers()['metadata-flavor'] === 'Google') {
      await page.close();
      return { status: 403, content: '' };
    }

    // Determine HTTP status code for response
    // Priority: Page's render:status_code meta tag > actual HTTP status
    // Exception: 304 Not Modified (cached) -> treat as 200 OK
    let statusCode = response.status();
    const newStatusCode =
      await page
        .$eval(
          'meta[name="render:status_code"]',
          (element) => parseInt(element.getAttribute('content') || ''))
        .catch(() => undefined);
    if (statusCode === 304) {
      statusCode = 200;
    }
    if (statusCode === 200 && newStatusCode) {
      statusCode = newStatusCode;
    }

    // Strip all scripts and imports to prevent continued loading after render
    await page.evaluate(stripPage);
    // Inject base href for proper resource resolution in serialized output
    const parsedUrl = url.parse(requestUrl);
    await page.evaluate(
      injectBaseHref, `${parsedUrl.protocol}//${parsedUrl.host}`);

    // Extract serialized HTML from DOM
    const result = await page.evaluate('document.firstElementChild.outerHTML');

    // Clean up page resources
    await page.close();
    return { status: statusCode, content: result };
  }

  // ===== screenshot() =====
  // Purpose: Render page and capture JPEG screenshot image
  // Use case: Generate visual snapshots of rendered pages at specified dimensions
  // Returns: JPEG image as binary Buffer
  //
  // Flow:
  //   1. Create Puppeteer page and set viewport to requested dimensions
  //   2. Navigate to URL and wait for network idle
  //   3. Capture screenshot as JPEG
  //   4. Close page and return buffer
  async screenshot(
    url: string,
    isMobile: boolean,
    dimensions: ViewportDimensions,
    options?: object): Promise<Buffer> {
    // Create new page in browser context
    const page = await this.browser.newPage();

    // Set viewport dimensions for screenshot
    // Note: May trigger page reload in some cases
    await page.setViewport(
      { width: dimensions.width, height: dimensions.height, isMobile });

    // Set mobile user agent if requested
    if (isMobile) {
      page.setUserAgent(MOBILE_USERAGENT);
    }

    // Capture main frame response for validation
    let response: puppeteer.Response | null = null;

    // Navigate to URL and wait for network idle
    // Timeout: 10 seconds (hard limit to prevent hanging)
    try {
      response =
        await page.goto(url, { timeout: 10000, waitUntil: 'networkidle0' });
    } catch (e) {
      console.error(e);
    }

    // Handle missing response - indicates page failed to load
    if (!response) {
      throw new ScreenshotError('NoResponse');
    }

    // Security check: Block access to Google Cloud metadata service
    if (response!.headers()['metadata-flavor'] === 'Google') {
      throw new ScreenshotError('Forbidden');
    }

    // Capture screenshot as JPEG binary buffer
    // Format: JPEG (lossy compression, smaller file size)
    // Encoding: binary (raw bytes, not base64)
    const screenshotOptions = Object.assign({}, options, { type: 'jpeg' as const, encoding: 'binary' as const });
    const buffer = await page.screenshot(screenshotOptions) as Buffer;

    // Clean up page resources
    await page.close();
    return buffer;
  }

  // ===== spritesheetScreenshot() =====
  // Purpose: Capture 6 sequential weather radar frames and stitch into PNG spritesheet
  // Use case: Generate animated radar texture atlas for ROKU device animation
  // Returns: PNG image as binary Buffer
  //
  // Design rationale:
  //   - Captures 6 frames from single page (not 6 separate page loads) for efficiency
  //   - Delay between frames allows rainviewer animation/data updates to progress
  //   - Single row layout: 6 frames placed horizontally (not vertically or grid)
  //   - Uses sharp library for memory-efficient image composition
  //
  // Flow:
  //   1. Create Puppeteer page and set viewport
  //   2. Navigate to URL and wait for network idle
  //   3. Capture 6 JPEG screenshots with delay between each
  //   4. Compose into horizontal PNG spritesheet (width*6 × height)
  //   5. Close page and return PNG buffer
  async spritesheetScreenshot(
    url: string,
    dimensions: ViewportDimensions,
    frameCount: number = 6): Promise<Buffer> {

    // Create new page in browser context - reused for all frame captures
    // Efficiency: Creating/destroying multiple pages is expensive
    const page = await this.browser.newPage();

    try {
      // Set viewport dimensions - applies to all 6 screenshots
      await page.setViewport({
        width: dimensions.width,
        height: dimensions.height,
        isMobile: false
      });

      // Array to store JPEG frame buffers before composition
      const frames: Buffer[] = [];

      // Set up console message listener BEFORE navigation
      // This ensures we catch frame-ready messages logged during page.goto()
      // HTML logs "FRAME_READY_1", "FRAME_READY_2", etc. when tiles load
      const readyMessages: string[] = [];
      page.on('console', msg => {
        const text = msg.text();
        if (text.startsWith('FRAME_READY_')) {
          readyMessages.push(text);
        }
      });

      // Navigate to HTML page and wait for network idle
      // Ensures map tile layer and rainviewer data fully loaded before capture starts
      // Console listener is active during this, so we catch frame-ready messages
      await page.goto(url, { timeout: this.config.timeout, waitUntil: 'networkidle0' });

      // Capture frameCount (default 6) sequential frames
      // Wait for HTML to signal when each frame is ready, then capture
      // This is reliable - we don't depend on guessed timings
      for (let i = 0; i < frameCount; i++) {
        const frameNum = i + 1;
        const readyMessage = `FRAME_READY_${frameNum}`;
        const timeoutMs = 15000; // 15 second max wait per frame
        const startTime = Date.now();

        // Poll for frame ready signal (tiles loaded, opacity set to 1.0)
        // Check every 100ms instead of continuous polling
        while (Date.now() - startTime < timeoutMs) {
          if (readyMessages.includes(readyMessage)) {
            readyMessages.splice(readyMessages.indexOf(readyMessage), 1);
            break;
          }
          await new Promise(resolve => setTimeout(resolve, 100));
        }

        // Also verify frame state via JavaScript evaluation
        // Double-check that frame is actually displayed and ready
        const isReady = await page.evaluate((num) => {
          return (window as any).spriteFrameState?.frameIndex === num &&
                 (window as any).spriteFrameState?.isReady === true;
        }, frameNum);

        if (!isReady) {
          console.warn(`Frame ${frameNum} not fully ready after wait, capturing anyway`);
        }

        // Capture screenshot as JPEG binary buffer
        const frame = await page.screenshot({
          type: 'jpeg',
          encoding: 'binary'
        }) as Buffer;
        frames.push(frame);
      }

      // Log frame state for debugging
      const frameTimestamps = await page.evaluate(() => {
        return (window as any).spriteFrameState;
      });
      console.log(`Captured ${frames.length} frames. Final frame state:`, frameTimestamps);

      // Compose frames into horizontal PNG spritesheet
      // Reverse frames so most recent (frame 0) appears on RIGHT, oldest on LEFT
      // This creates timeline from left (past) to right (present)
      console.log('Frame order BEFORE reverse: 0=newest, 5=oldest');
      frames.reverse();
      console.log('Frame order AFTER reverse: 0=oldest, 5=newest (right should be current)');
      return await this.composeSpritesheetPNG(frames, dimensions);

    } finally {
      // Ensure page is closed even if error occurs
      // Critical for resource cleanup (Chrome process memory)
      await page.close();
    }
  }

  // ===== composeSpritesheetPNG() (private helper) =====
  // Purpose: Composite 6 JPEG frames into single PNG spritesheet
  // Returns: PNG image buffer (width*6 × height dimensions)
  //
  // Frame layout (horizontal, oldest→newest left to right):
  //   Position 0 (left):   oldest frame (1 hour ago)
  //   Position 1-4:        progressively newer frames
  //   Position 5 (right):  most recent frame (now/current)
  //
  // Frames are reversed before compositing so timeline flows left→right (past→present)
  private async composeSpritesheetPNG(
    frames: Buffer[],
    dimensions: ViewportDimensions): Promise<Buffer> {

    // Build sharp composite specification
    // Maps each JPEG frame to horizontal position in final spritesheet
    // Sharp composite() stitches multiple images at specified (left, top) coordinates
    const compositeSpec = frames.map((frame, index) => ({
      input: frame,
      left: dimensions.width * index,  // Position frame horizontally (frame N at x = width*N)
      top: 0                           // All frames on same row
    }));

    // Create blank canvas: width*6 (all frames side-by-side) × height (single row)
    // Use black background (matches typical radar UI background)
    // sharp() with create option generates a blank image with specified dimensions and color
    const spritesheet = sharp({
      create: {
        width: dimensions.width * 6,      // Total width: 6 frames wide
        height: dimensions.height,         // Height: single frame height
        channels: 4,                       // RGBA for compatibility
        background: { r: 0, g: 0, b: 0, alpha: 1 }
      }
    });

    // Composite all frames onto canvas
    // sharp uses highly optimized image processing (C++ bindings via libvips)
    // Outputs PNG buffer optimized for size and rendering performance
    return spritesheet
      .composite(compositeSpec)
      .png({ quality: 85 })   // Balance: quality vs file size (85 = high quality)
      .toBuffer();
  }
}

type ErrorType = 'Forbidden' | 'NoResponse';

export class ScreenshotError extends Error {
  type: ErrorType;

  constructor(type: ErrorType) {
    super(type);

    this.name = this.constructor.name;

    this.type = type;
  }
}
