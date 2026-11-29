# CLAUDE.md

This file provides guidance to Claude Code (claude.ai/code) when working with code in this repository.

## Overview

This is **Rendertron**, a headless Chrome rendering service designed to render and serialize web pages on the fly. It's built with TypeScript, Koa (web framework), and Puppeteer (Chrome automation library). The service is used to serve pre-rendered content to bots, search engines, and link rendering services that don't execute JavaScript.

## Development Commands

### Building
```bash
npm run build
```
Compiles TypeScript files from `src/` to JavaScript in `build/`. Runs tsc with strict type checking enabled.

### Running locally
```bash
npm run start
```
Starts the Rendertron server on port 3000 (or port specified in `config.json` or `PORT` env var). Requires a local Chrome/Chromium installation.

### Development with auto-reload
```bash
npm run monitor
```
Runs the server with nodemon for auto-restart on file changes.

### Linting
```bash
npm run lint
```
Runs tslint to check code style (defined in `tslint.json`). Enforces strict rules including no-any, prefer-const, trailing-comma, and more.

### Code formatting
```bash
npm run format
```
Formats TypeScript files in `src/` using clang-format per `.clang-format` rules.

### Testing
```bash
npm test
```
Builds the project, installs test dependencies, and runs tests using AVA. The test timeout is 5 seconds.

```bash
npm run test-cache
```
Tests the Google Cloud Datastore cache implementation (requires gcloud emulator setup).

## Architecture

### Request Flow
1. **Rendertron class** (`src/rendertron.ts`) - Main HTTP server that routes requests through Koa middleware
   - Launches a Puppeteer browser instance on startup
   - Exposes two main endpoints: `/render/<url>` and `/screenshot/<url>`
   - Optionally enables caching middleware if `datastoreCache` is true in config
   - Validates URLs to prevent file system access via Chrome

2. **Renderer class** (`src/renderer.ts`) - Core rendering logic
   - `serialize()` - Renders a page and returns serialized HTML
   - `screenshot()` - Captures a screenshot of a page
   - Handles both mobile and desktop viewports
   - Auto-detects when pages finish loading (waits for network idle + render time)
   - Strips scripts/imports to prevent continued loading after serialization
   - Injects base href to verify resource loading

3. **Configuration** (`src/config.ts`) - Loads and manages config from `config.json`
   - `datastoreCache` - Enable Google Cloud Datastore caching (default: false)
   - `timeout` - Render timeout in milliseconds (default: 10000)
   - `port` - Server port (default: 3000, overridden by `PORT` env var)
   - `width`/`height` - Default viewport dimensions (default: 1000x1000)

4. **Caching** (`src/datastore-cache.ts`) - Optional Google Cloud Datastore cache layer
   - Middleware that caches rendered responses to avoid re-rendering
   - Only active when `datastoreCache` is true in config

### Middleware Stack (in order)
- Logger (koaLogger)
- Compression (koaCompress)
- Body parser (bodyParser)
- Home page (/)
- Health check (_ah/health)
- Optional cache layer
- Render endpoint (/render/:url)
- Screenshot endpoints (/screenshot/:url for GET and POST)

### Express Middleware
The `middleware/` directory contains Express.js middleware for differential serving:
- Checks user agent to determine if requests should be proxied through Rendertron
- Passes configured user agent patterns and URL exclusions
- Can inject web components polyfills for Shadow DOM support

## Important Constraints

- **Rendering timeout**: Hard 10-second limit on rendering. Pages must load and render within this budget.
- **URL validation**: Only http/https URLs are allowed. File protocol (file://) is blocked to prevent file system access.
- **Mobile user agent**: Uses a Pixel 2 XL Android user agent for mobile rendering mode.
- **Shadow DOM**: Requires Shady DOM polyfill for web components compatibility (can be injected via `wc-inject-shadydom` query param).
- **Script/import stripping**: After page load, all script and import tags are removed to prevent further resource loading.

## Code Style

- **Strict TypeScript**: `noUnusedLocals`, `noUnusedParameters`, and strict type checking enabled
- **No-any rule**: Avoid implicit `any` types
- **Linting**: Use `npm run lint` before committing
- **Formatting**: Use `npm run format` for consistent code style (spaces, no trailing whitespace)
- **Semicolons**: Required at end of statements
- **Quotes**: Single quotes preferred
- **Trailing commas**: Required in multiline contexts

## Configuration

Create a `config.json` in the project root to override defaults:
```json
{
  "port": 3000,
  "timeout": 10000,
  "datastoreCache": false,
  "width": 1000,
  "height": 1000
}
```

Alternatively, set the `PORT` environment variable to override the port.

## Key Files

- `src/rendertron.ts` - Main HTTP server
- `src/renderer.ts` - Core rendering engine
- `src/config.ts` - Configuration management
- `src/datastore-cache.ts` - Optional caching layer
- `src/test/` - Test files (app-test.ts, datastore-cache-test.ts)
- `middleware/` - Express.js middleware for differential serving
- `src/index.html` - Landing page served at root
- `bin/rendertron` - CLI entry point
