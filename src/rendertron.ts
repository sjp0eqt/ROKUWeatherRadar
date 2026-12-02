import * as Koa from 'koa';
import * as bodyParser from 'koa-bodyparser';
import * as koaCompress from 'koa-compress';
import * as route from 'koa-route';
import * as koaSend from 'koa-send';
import * as koaLogger from 'koa-logger';
import * as path from 'path';
import * as puppeteer from 'puppeteer';
import * as url from 'url';

import {Renderer, ScreenshotError} from './renderer';
import {Config, ConfigManager} from './config';

// ===== Rendertron Server =====
// HTTP server that routes rendering requests to Puppeteer Chrome browser
// Endpoints:
//   GET  /                - Landing page (index.html)
//   GET  /_ah/health      - Health check (used by load balancers)
//   GET  /render/<url>    - Render page and return serialized HTML
//   GET  /screenshot/<url> - Capture page screenshot (JPEG)
//   POST /screenshot/<url> - Capture page screenshot with POST body options (JPEG)
//   GET  /spritesheet/<url> - Capture 6 sequential frames and return PNG spritesheet
//
// URL is provided in path as encoded string; query params specify rendering options
export class Rendertron {
  app: Koa = new Koa();
  private config: Config = ConfigManager.config;
  private renderer: Renderer|undefined;
  private port = process.env.PORT;

  // ===== initialize() =====
  // Purpose: Start Rendertron HTTP server and wire up routes
  // Flow:
  //   1. Load configuration from config.json (or use defaults)
  //   2. Launch Puppeteer browser instance
  //   3. Set up Koa middleware stack (logging, compression, body parsing)
  //   4. Register all route handlers
  //   5. Start listening on configured port
  async initialize() {
    // Load configuration from config.json file (if exists) or use defaults
    // Config can also be overridden via PORT environment variable
    this.config = await ConfigManager.getConfiguration();

    // Port priority: ENV var > config.json > default (3000)
    this.port = this.port || this.config.port;

    // Launch Puppeteer browser instance
    // --no-sandbox flag: required in Docker/containerized environments
    // Single browser instance is reused across all rendering requests (efficiency)
    const browser = await puppeteer.launch({args: ['--no-sandbox']});
    this.renderer = new Renderer(browser, this.config);

    // ===== Middleware Stack (in order) =====
    // Order matters: logs before compression, compression before body parsing, etc.

    // Logger middleware: logs all HTTP requests (method, URL, response time)
    this.app.use(koaLogger());

    // Compression middleware: compress response bodies (gzip, deflate, brotli)
    // Reduces bandwidth for large HTML/image responses
    this.app.use(koaCompress());

    // Body parser middleware: parse request bodies (JSON, form data, etc.)
    // Required for POST /screenshot endpoint which accepts options
    this.app.use(bodyParser());

    // ===== Route: GET / (Landing Page) =====
    // Serves index.html from src/ directory
    this.app.use(route.get('/', async (ctx: Koa.Context) => {
      await koaSend(
        ctx, 'index.html', { root: path.resolve(__dirname, '../src') });
    }));

    // ===== Route: GET /public/:file (Static Files) =====
    // Serves static files from public/ directory (e.g., ROKU_Radar_V01.html)
    // These files are part of the spritesheet service (HTML templates, assets)
    // Cache control: 1 hour for static assets (radar data updates hourly)
    this.app.use(route.get('/public/:file(.*)', async (ctx: Koa.Context) => {
      try {
        await koaSend(ctx, ctx.params.file, {
          root: path.resolve(__dirname, '../public'),
          maxAge: 3600000  // 1 hour cache for static assets
        });
      } catch (error) {
        ctx.status = 404;
        ctx.body = 'File not found';
      }
    }));

    // ===== Route: GET /_ah/health (Health Check) =====
    // Simple health check for load balancers / orchestration systems
    // Response: 'OK' with 200 status
    this.app.use(
      route.get('/_ah/health', (ctx: Koa.Context) => ctx.body = 'OK'));

    // ===== Optional: Datastore Cache Middleware =====
    // Caches rendered responses to avoid re-rendering identical requests
    // Only active if datastoreCache: true in config.json
    // Requires Google Cloud Datastore setup
    if (this.config.datastoreCache) {
      const { DatastoreCache } = await import('./datastore-cache');
      this.app.use(new DatastoreCache().middleware());
    }

    // ===== Route: GET /render/:url =====
    // Render HTML page and return serialized DOM content
    // Query params: ?mobile (optional, enables mobile viewport)
    this.app.use(
      route.get('/render/:url(.*)', this.handleRenderRequest.bind(this)));

    // ===== Route: GET/POST /screenshot/:url =====
    // Capture JPEG screenshot of rendered page
    // Query params: ?width=W&height=H&mobile (optional)
    // POST body can include Puppeteer screenshot options
    this.app.use(route.get(
      '/screenshot/:url(.*)', this.handleScreenshotRequest.bind(this)));
    this.app.use(route.post(
      '/screenshot/:url(.*)', this.handleScreenshotRequest.bind(this)));

    // ===== Route: GET /spritesheet/:url =====
    // Capture 6 sequential frames and compose into PNG spritesheet
    // For ROKU animated weather radar visualization
    // Query params: ?width=W&height=H (required, dimensions for each frame)
    // Returns: PNG image (width*6 × height dimensions)
    this.app.use(route.get(
      '/spritesheet/:url(.*)', this.handleSpritesheetRequest.bind(this)));

    // Start listening on configured port
    return this.app.listen(this.port, () => {
      console.log(`Listening on port ${this.port}`);
    });
  }

  // ===== restricted() (private helper) =====
  // Purpose: Validate that URL is safe to render
  // Security: Block non-HTTP(S) protocols to prevent file:// access
  // Returns: true if URL is restricted/unsafe
  restricted(href: string): boolean {
    const parsedUrl = url.parse(href);
    const protocol = parsedUrl.protocol || '';

    // Only allow http:// and https:// protocols
    // Blocks file://, ftp://, data:// etc. which could expose file system
    if (!protocol.match(/^https?/)) {
      return true;
    }

    return false;
  }

  // ===== handleRenderRequest() =====
  // Purpose: Handle GET /render/:url requests
  // Returns: Serialized HTML content (for search engines and bots)
  async handleRenderRequest(ctx: Koa.Context, url: string) {
    // Validate renderer is initialized
    if (!this.renderer) {
      throw (new Error('No renderer initalized yet.'));
    }

    // Validate URL is safe (must be http/https)
    if (this.restricted(url)) {
      ctx.status = 403;
      return;
    }

    // Check for ?mobile query param to enable mobile viewport
    const mobileVersion = 'mobile' in ctx.query ? true : false;

    // Call Renderer to serialize page content
    const serialized = await this.renderer.serialize(url, mobileVersion);

    // Mark response as coming from Rendertron (for debugging/monitoring)
    ctx.set('x-renderer', 'rendertron');
    ctx.status = serialized.status;
    ctx.body = serialized.content;
  }

  // ===== handleScreenshotRequest() =====
  // Purpose: Handle GET/POST /screenshot/:url requests
  // Returns: JPEG image buffer (visual snapshot of rendered page)
  // Query params: ?width=<px>&height=<px>&mobile (optional)
  // POST body: Puppeteer screenshot options (e.g., clip, omitBackground)
  async handleScreenshotRequest(ctx: Koa.Context, url: string) {
    // Validate renderer is initialized
    if (!this.renderer) {
      throw (new Error('No renderer initalized yet.'));
    }

    // Validate URL is safe
    if (this.restricted(url)) {
      ctx.status = 403;
      return;
    }

    // Extract screenshot options from POST body (if present)
    let options = undefined;
    if (ctx.method === 'POST' && ctx.request.body) {
      options = ctx.request.body;
    }

    // Parse viewport dimensions from query params
    // Fallback to config defaults if not specified
    const dimensions = {
      width: Number(ctx.query['width']) || this.config.width,
      height: Number(ctx.query['height']) || this.config.height
    };

    // Check for ?mobile query param
    const mobileVersion = 'mobile' in ctx.query ? true : false;

    try {
      // Capture screenshot
      const img = await this.renderer.screenshot(
        url, mobileVersion, dimensions, options);

      // Set response headers for JPEG image
      ctx.set('Content-Type', 'image/jpeg');
      ctx.set('Content-Length', img.length.toString());
      ctx.body = img;
    } catch (error) {
      // Handle rendering errors
      const err = error as ScreenshotError;
      ctx.status = err.type === 'Forbidden' ? 403 : 500;
    }
  }

  // ===== handleSpritesheetRequest() =====
  // Purpose: Handle GET /spritesheet/:url requests
  // Returns: PNG image buffer containing 6-frame horizontal spritesheet
  // For ROKU animated weather radar visualization
  // Query params: ?width=<px>&height=<px> (required - dimensions for each frame)
  //
  // Flow:
  //   1. Validate URL and dimensions
  //   2. Call Renderer.spritesheetScreenshot()
  //   3. Renderer captures 6 sequential frames with delay between each
  //   4. Renderer stitches frames into horizontal PNG spritesheet
  //   5. Return PNG to client
  async handleSpritesheetRequest(ctx: Koa.Context, url: string) {
    // Validate renderer is initialized
    if (!this.renderer) {
      throw (new Error('No renderer initalized yet.'));
    }

    // Validate URL is safe
    if (this.restricted(url)) {
      ctx.status = 403;
      return;
    }

    // Parse viewport dimensions from query params
    // These dimensions apply to EACH of the 6 frames
    const width = Number(ctx.query['width']) || this.config.width;
    const height = Number(ctx.query['height']) || this.config.height;

    // Validate dimensions are reasonable (prevent memory exhaustion attacks)
    // Min: 256px (too small to be useful)
    // Max: 4096x2160 (1080p wide, can support multiple displays)
    if (width < 256 || width > 4096 || height < 256 || height > 2160) {
      ctx.status = 400;
      ctx.body = 'Invalid dimensions. Width: 256-4096px, Height: 256-2160px';
      return;
    }

    const dimensions = { width, height };

    try {
      // Capture 6 sequential frames and compose into PNG spritesheet
      // Final dimensions: (width*6) × height
      const pngBuffer = await this.renderer.spritesheetScreenshot(url, dimensions);

      // Set response headers for PNG image
      ctx.set('Content-Type', 'image/png');
      ctx.set('Content-Length', pngBuffer.length.toString());
      // Cache spritesheet for 1 hour (rainviewer data updates hourly)
      ctx.set('Cache-Control', 'public, max-age=3600');
      ctx.body = pngBuffer;
    } catch (error) {
      // Log error for debugging
      console.error(`Spritesheet error for ${url}:`, error);

      // Return 500 error
      ctx.status = 500;
      ctx.body = `Failed to generate spritesheet: ${(error as Error).message}`;
    }
  }
}

// ===== Error Handling =====
// Global error handler for uncaught exceptions
// Logs error and exits process (allows orchestration tools to restart)
async function logUncaughtError(error: Error) {
  console.error('Uncaught exception');
  console.error(error);
  process.exit(1);
}

// ===== Server Startup =====
// Only start server if this file is run directly (not imported as module)
// Allows this file to be imported in tests without auto-starting server
if (!module.parent) {
  const rendertron = new Rendertron();
  rendertron.initialize();

  // Handle uncaught exceptions and unhandled promise rejections
  process.on('uncaughtException', logUncaughtError);
  process.on('unhandledRejection', logUncaughtError);
}
