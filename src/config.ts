// ===== Configuration Management =====
// Loads Rendertron server configuration from config.json (optional)
// Falls back to defaults if file not found or incomplete
//
// Configuration options:
//   - datastoreCache: Enable Google Cloud Datastore caching (default: false)
//   - timeout: Rendering timeout in milliseconds (default: 10000)
//   - port: Server port (default: '3000', overridden by PORT env var)
//   - width: Default viewport width in pixels (default: 1000)
//   - height: Default viewport height in pixels (default: 1000)

'use strict';

import * as fs from 'fs';
import * as path from 'path';

const CONFIG_PATH = path.resolve(__dirname, '../config.json');

// Config type definition
export type Config = {
    datastoreCache: boolean;
    timeout: number;
    port: string;
    width: number;
    height: number;
};

export class ConfigManager {
    // Default configuration values
    public static config: Config = {
        datastoreCache: false,
        timeout: 10000,
        port: '3000',
        width: 1000,
        height: 1000,
    };

    // ===== getConfiguration() =====
    // Attempts to load config.json from project root
    // If file exists, merges its values with defaults
    // Returns complete configuration object
    static async getConfiguration(): Promise<Config> {
        try {
            // Check if config.json exists
            if (fs.existsSync(CONFIG_PATH)) {
                // Read and parse config.json
                const fileContent = fs.readFileSync(CONFIG_PATH, 'utf-8');
                const fileConfig = JSON.parse(fileContent);
                // Merge file config with defaults (file values override defaults)
                ConfigManager.config = Object.assign(ConfigManager.config, fileConfig);
            }
        } catch (error) {
            // Log warning but don't fail - use defaults
            console.warn(`Config load warning (using defaults): ${error}`);
        }
        return ConfigManager.config;
    }
}

