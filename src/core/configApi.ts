import * as fs from "fs";
import * as path from "path";

// All configurable environment variables with their metadata
export const CONFIG_SCHEMA = {
  // General
  PORT: { type: "number", default: "8978", category: "general", label: "Server Port" },
  PROVIDERS: { type: "string", default: "torbox,realdebrid", category: "general", label: "Active Providers" },

  // Indexer Selection
  INDEXER_PROVIDER: { type: "select", default: "auto", options: ["auto", "jackett", "prowlarr"], category: "indexers", label: "Indexer Provider" },

  // Jackett
  JACKETT_URL: { type: "string", default: "", category: "indexers", label: "Jackett URL" },
  JACKETT_API_KEY: { type: "password", default: "", category: "indexers", label: "Jackett API Key" },
  JACKETT_CATEGORIES: { type: "string", default: "", category: "indexers", label: "Jackett Categories" },
  JACKETT_INDEXER_IDS: { type: "string", default: "", category: "indexers", label: "Jackett Indexer IDs" },
  JACKETT_SEARCH_LIMIT: { type: "number", default: "100", category: "indexers", label: "Jackett Search Limit" },
  JACKETT_TIMEOUT_MS: { type: "number", default: "120000", category: "indexers", label: "Jackett Timeout (ms)" },
  JACKETT_REDIRECT_MAX_HOPS: { type: "number", default: "5", category: "indexers", label: "Jackett Max Redirect Hops" },

  // Prowlarr
  PROWLARR_URL: { type: "string", default: "", category: "indexers", label: "Prowlarr URL" },
  PROWLARR_API_KEY: { type: "password", default: "", category: "indexers", label: "Prowlarr API Key" },
  PROWLARR_CATEGORIES: { type: "string", default: "", category: "indexers", label: "Prowlarr Categories" },
  PROWLARR_INDEXER_IDS: { type: "string", default: "", category: "indexers", label: "Prowlarr Indexer IDs" },
  PROWLARR_SEARCH_LIMIT: { type: "number", default: "100", category: "indexers", label: "Prowlarr Search Limit" },
  PROWLARR_TIMEOUT_MS: { type: "number", default: "120000", category: "indexers", label: "Prowlarr Timeout (ms)" },
  PROWLARR_REDIRECT_MAX_HOPS: { type: "number", default: "5", category: "indexers", label: "Prowlarr Max Redirect Hops" },

  // TorBox
  TORBOX_API_KEY: { type: "password", default: "", category: "torbox", label: "TorBox API Key" },
  TORBOX_BASE_URL: { type: "string", default: "https://api.torbox.app", category: "torbox", label: "TorBox Base URL" },
  TORBOX_WEBDAV_URL: { type: "string", default: "https://webdav.torbox.app", category: "torbox", label: "TorBox WebDAV URL" },
  TORBOX_WEBDAV_USERNAME: { type: "string", default: "", category: "torbox", label: "TorBox WebDAV Username" },
  TORBOX_WEBDAV_PASSWORD: { type: "password", default: "", category: "torbox", label: "TorBox WebDAV Password" },

  // Real-Debrid
  RD_ACCESS_TOKEN: { type: "password", default: "", category: "realdebrid", label: "Real-Debrid Access Token" },
  RD_API_BASE: { type: "string", default: "https://api.real-debrid.com/rest/1.0", category: "realdebrid", label: "Real-Debrid API Base" },
  RD_WEBDAV_URL: { type: "string", default: "https://dav.real-debrid.com", category: "realdebrid", label: "Real-Debrid WebDAV URL" },
  RD_WEBDAV_USERNAME: { type: "string", default: "", category: "realdebrid", label: "Real-Debrid WebDAV Username" },
  RD_WEBDAV_PASSWORD: { type: "password", default: "", category: "realdebrid", label: "Real-Debrid WebDAV Password" },

  // AllDebrid
  ALLDEBRID_API_KEY: { type: "password", default: "", category: "alldebrid", label: "AllDebrid API Key" },
  ALLDEBRID_WEBDAV_URL: { type: "string", default: "", category: "alldebrid", label: "AllDebrid WebDAV URL" },
  ALLDEBRID_WEBDAV_USERNAME: { type: "string", default: "", category: "alldebrid", label: "AllDebrid WebDAV Username" },
  ALLDEBRID_WEBDAV_PASSWORD: { type: "password", default: "", category: "alldebrid", label: "AllDebrid WebDAV Password" },

  // Premiumize
  PREMIUMIZE_API_KEY: { type: "password", default: "", category: "premiumize", label: "Premiumize API Key" },
  PREMIUMIZE_API_BASE: { type: "string", default: "https://www.premiumize.me/api", category: "premiumize", label: "Premiumize API Base" },
  PREMIUMIZE_WEBDAV_URL: { type: "string", default: "https://webdav.premiumize.me", category: "premiumize", label: "Premiumize WebDAV URL" },
  PREMIUMIZE_WEBDAV_USERNAME: { type: "string", default: "", category: "premiumize", label: "Premiumize WebDAV Username" },
  PREMIUMIZE_WEBDAV_PASSWORD: { type: "password", default: "", category: "premiumize", label: "Premiumize WebDAV Password" },

  // Seerr / Overseerr / Jellyseerr (all API-compatible)
  SEERR_URL: { type: "string", default: "", category: "seerr", label: "Seerr URL (or Overseerr/Jellyseerr)" },
  SEERR_API_KEY: { type: "password", default: "", category: "seerr", label: "Seerr API Key (or Overseerr/Jellyseerr)" },
  SEERR_AUTH: { type: "password", default: "", category: "seerr", label: "Webhook Auth Header" },
  POLL_INTERVAL_S: { type: "number", default: "30", category: "seerr", label: "Poll Interval (seconds)" },

  // ARR integrations
  PROVIDER_RECONCILIATION_ENABLED: { type: "boolean", default: "false", category: "arr", label: "Enable Provider Reconciliation" },
  PROVIDER_RECONCILIATION_RECENT_INTERVAL_MS: { type: "number", default: "900000", category: "arr", label: "Recent Scan Interval (ms)" },
  PROVIDER_RECONCILIATION_FULL_INTERVAL_MS: { type: "number", default: "21600000", category: "arr", label: "Full Scan Interval (ms)" },
  PROVIDER_RECONCILIATION_RECENT_LIMIT: { type: "number", default: "30", category: "arr", label: "Recent Items Limit" },
  PROVIDER_RECONCILIATION_RUN_FULL_ON_START: { type: "boolean", default: "true", category: "arr", label: "Run Full Scan on Startup" },
  PROVIDER_RECONCILIATION_RADARR_URL: { type: "string", default: "", category: "arr", label: "Radarr URL" },
  PROVIDER_RECONCILIATION_RADARR_API_KEY: { type: "password", default: "", category: "arr", label: "Radarr API Key" },
  PROVIDER_RECONCILIATION_SONARR_URL: { type: "string", default: "", category: "arr", label: "Sonarr URL" },
  PROVIDER_RECONCILIATION_SONARR_API_KEY: { type: "password", default: "", category: "arr", label: "Sonarr API Key" },

  // Runtime Services
  RUN_WEBHOOK: { type: "boolean", default: "true", category: "services", label: "Run Webhook Server" },
  RUN_POLLER: { type: "boolean", default: "false", category: "services", label: "Run Seerr Poller" },
  RUN_MOUNT: { type: "boolean", default: "false", category: "services", label: "Auto-Mount WebDAV" },
  RUN_DEAD_SCANNER: { type: "boolean", default: "false", category: "services", label: "Run Dead Scanner" },
  RUN_DEAD_SCANNER_WATCH: { type: "boolean", default: "false", category: "services", label: "Dead Scanner Watch Mode" },
  RUN_ORGANIZER_WATCH: { type: "boolean", default: "false", category: "services", label: "Organizer Watch Mode" },
  ARR_DOWNLOADS_PATH: { type: "string", default: "", category: "arr", label: "ARR Downloads Path" },

  // Mount Settings
  MOUNT_BASE: { type: "string", default: "/mnt/schrodrive", category: "mounts", label: "Mount Base Path" },
  RCLONE_PATH: { type: "string", default: "rclone", category: "mounts", label: "Rclone Path" },
  MOUNT_OPTIONS: { type: "string", default: "", category: "mounts", label: "Mount Options" },
  MOUNT_ALLOW_OTHER: { type: "boolean", default: "true", category: "mounts", label: "Allow Other Users" },
  MOUNT_UID: { type: "number", default: "", category: "mounts", label: "Mount UID" },
  PUID: { type: "number", default: "", category: "mounts", label: "PUID (alias for UID)" },
  MOUNT_GID: { type: "number", default: "", category: "mounts", label: "Mount GID" },
  PGID: { type: "number", default: "", category: "mounts", label: "PGID (alias for GID)" },
  MOUNT_DIR_PERMS: { type: "string", default: "", category: "mounts", label: "Directory Permissions" },
  MOUNT_FILE_PERMS: { type: "string", default: "", category: "mounts", label: "File Permissions" },
  MOUNT_VFS_CACHE_MODE: { type: "select", default: "full", options: ["off", "minimal", "writes", "full"], category: "mounts", label: "VFS Cache Mode" },
  MOUNT_DIR_CACHE_TIME: { type: "string", default: "12h", category: "mounts", label: "Dir Cache Time" },
  MOUNT_POLL_INTERVAL: { type: "string", default: "0", category: "mounts", label: "Poll Interval" },
  MOUNT_BUFFER_SIZE: { type: "string", default: "32M", category: "mounts", label: "Buffer Size" },
  MOUNT_VFS_READ_CHUNK_SIZE: { type: "string", default: "32M", category: "mounts", label: "VFS Read Chunk Size" },
  MOUNT_VFS_READ_CHUNK_SIZE_LIMIT: { type: "string", default: "off", category: "mounts", label: "VFS Read Chunk Size Limit" },
  MOUNT_VFS_CACHE_MAX_AGE: { type: "string", default: "720h", category: "mounts", label: "VFS Cache Max Age" },
  MOUNT_CACHE_DIR: { type: "string", default: "", category: "mounts", label: "Cache Folder" },
  PLEX_URL: { type: "string", default: "", category: "mounts", label: "Plex URL" },
  PLEX_TOKEN: { type: "password", default: "", category: "mounts", label: "Plex Token" },
  CACHE_WARM_ENABLED: { type: "boolean", default: "true", category: "mounts", label: "Warm Up What's Next" },
  CACHE_PREWARM: { type: "select", default: "webdav", options: ["webdav", "all", "off"], category: "mounts", label: "Pre-warm Every Title's Start" },
  CACHE_SPOT_CHECKS: { type: "number", default: "5", category: "mounts", label: "Spot Checks per Library" },
  PLEX_REFRESH_ON_MOUNT: { type: "boolean", default: "true", category: "mounts", label: "Rescan Plex After Outages" },
  WEBDAV_REFRESH_PER_SEC: { type: "number", default: "2", category: "mounts", label: "WebDAV Folder Refresh per Second" },
  CORS_ORIGINS: { type: "string", default: "", category: "general", label: "Allowed Browser Origins" },
  UPDATE_GUARD_MAX_HOLD_H: { type: "number", default: "6", category: "updates", label: "Hold Updates While Busy (hours)" },
  ORG_MAX_FILES: { type: "number", default: "100000", category: "organizer", label: "Organizer File Limit" },
  MOUNT_VFS_CACHE_MAX_SIZE: { type: "string", default: "50G", category: "mounts", label: "VFS Cache Max Size" },

  // Dead Scanner
  DEAD_SCAN_INTERVAL_S: { type: "number", default: "600", category: "services", label: "Dead Scan Interval (seconds)" },
  DEAD_IDLE_MIN: { type: "number", default: "120", category: "services", label: "Dead Idle Threshold (minutes)" },

  // Organizer
  TMDB_API_KEY: { type: "password", default: "", category: "organizer", label: "TMDB API Key" },
  ORGANIZED_BASE: { type: "string", default: "", category: "organizer", label: "Organized Base Path" },
  ORGANIZER_MODE: { type: "select", default: "symlink", options: ["symlink", "copy", "move"], category: "organizer", label: "Organizer Mode" },
  ORGANIZER_FILENAME_MODE: { type: "select", default: "canonical", options: ["canonical", "original"], category: "organizer", label: "Organizer Filename Mode" },
  ORG_SCAN_INTERVAL_S: { type: "number", default: "300", category: "organizer", label: "Organizer Scan Interval (seconds)" },

  // Auto-Update
  AUTO_UPDATE_ENABLED: { type: "boolean", default: "false", category: "updates", label: "Enable Auto-Update" },
  AUTO_UPDATE_INTERVAL_S: { type: "number", default: "3600", category: "updates", label: "Update Check Interval (seconds)" },
  AUTO_UPDATE_STRATEGY: { type: "select", default: "exit", options: ["exit", "git"], category: "updates", label: "Update Strategy" },
  REPO_OWNER: { type: "string", default: "moderniselife", category: "updates", label: "Repository Owner" },
  REPO_NAME: { type: "string", default: "SchroDrive", category: "updates", label: "Repository Name" },
} as const;

export type ConfigKey = keyof typeof CONFIG_SCHEMA;

const CONFIG_KEY_ALIASES: Record<string, readonly string[]> = {
  ALLDEBRID_API_KEY: ["AD_API_KEY"],
  ALLDEBRID_WEBDAV_URL: ["AD_WEBDAV_URL"],
  ALLDEBRID_WEBDAV_USERNAME: ["AD_WEBDAV_USERNAME"],
  ALLDEBRID_WEBDAV_PASSWORD: ["AD_WEBDAV_PASSWORD"],
  PREMIUMIZE_API_KEY: ["PM_API_KEY"],
  PREMIUMIZE_WEBDAV_URL: ["PM_WEBDAV_URL"],
  PREMIUMIZE_WEBDAV_USERNAME: ["PM_WEBDAV_USERNAME"],
  PREMIUMIZE_WEBDAV_PASSWORD: ["PM_WEBDAV_PASSWORD"],
};

interface ConfigValue {
  value: string;
  source: "env" | "file" | "default";
  /** Distinguishes the real process environment from Bun-loaded .env data. */
  provenance: "CONTAINER_ENV" | "PERSISTED_DOTENV" | "DEFAULT";
  locked: boolean;
  schema: (typeof CONFIG_SCHEMA)[ConfigKey];
}

export type ConfigData = Record<ConfigKey, ConfigValue>;
export type ConfigProvenance = ConfigData[ConfigKey]["provenance"];

export interface ConfigSourceOptions {
  /** Test/embedding override; production reads the original process env. */
  containerEnvKeys?: ReadonlySet<string>;
  envPath?: string;
}

/**
 * Bun can load .env values into process.env before application modules run.
 * Reading /proc/self/environ preserves the original environment boundary on
 * Linux/Docker so persisted values are not incorrectly shown as locked.
 */
export function getOriginalEnvironmentKeys(): Set<string> {
  try {
    const raw = fs.readFileSync("/proc/self/environ");
    return new Set(
      raw
        .toString("utf8")
        .split("\0")
        .map((entry) => entry.slice(0, entry.indexOf("=")))
        .filter(Boolean),
    );
  } catch {
    return new Set(Object.keys(process.env));
  }
}

// Find the .env file path
function findEnvPath(): string {
  // Check multiple possible locations
  const candidates = [
    "/config/.env", // persistent Docker configuration mount
    path.join(process.cwd(), ".env"),
    path.join(__dirname, "..", ".env"),
    "/app/.env", // Docker container path
  ];

  for (const p of candidates) {
    if (fs.existsSync(p)) {
      return p;
    }
  }

  // Prefer the persistent configuration mount when it is available so a
  // settings save survives container recreation.
  if (fs.existsSync("/config")) return "/config/.env";

  // Default to cwd
  return path.join(process.cwd(), ".env");
}

// Parse .env file into a map
function parseEnvFile(filePath: string): Map<string, string> {
  const result = new Map<string, string>();

  if (!fs.existsSync(filePath)) {
    return result;
  }

  const content = fs.readFileSync(filePath, "utf-8");
  const lines = content.split("\n");

  for (const line of lines) {
    const trimmed = line.trim();
    // Skip comments and empty lines
    if (!trimmed || trimmed.startsWith("#")) continue;

    const eqIndex = trimmed.indexOf("=");
    if (eqIndex === -1) continue;

    const key = trimmed.substring(0, eqIndex).trim();
    let value = trimmed.substring(eqIndex + 1).trim();

    // Remove surrounding quotes if present
    if ((value.startsWith('"') && value.endsWith('"')) || (value.startsWith("'") && value.endsWith("'"))) {
      value = value.slice(1, -1);
    }

    result.set(key, value);
  }

  return result;
}

/** Resolve a runtime setting, falling back to the value persisted in .env. */
export function resolveRuntimeOrPersistedValue(runtimeValue: string | undefined, persistedValue: string | undefined): string {
  return runtimeValue !== undefined && runtimeValue !== "" ? runtimeValue : persistedValue || "";
}

/** Read one persisted setting without exposing or logging its value. */
export function getPersistedEnvValue(key: ConfigKey): string {
  return parseEnvFile(findEnvPath()).get(key) || "";
}

/**
 * Make persisted GUI settings available to the runtime configuration.
 *
 * Docker may provide empty placeholders for settings that are saved in the
 * mounted .env file.  The settings API already knows how to read that file,
 * but modules constructing the runtime config read process.env directly.
 * Hydrate only missing/empty schema keys so real container environment values
 * retain precedence while every GUI-backed setting follows the same startup
 * path.
 */
export function loadPersistedConfigIntoRuntimeEnv(): void {
  const fileValues = parseEnvFile(findEnvPath());

  for (const key of Object.keys(CONFIG_SCHEMA)) {
    const aliases = CONFIG_KEY_ALIASES[key] || [];
    const runtimeKey = [key, ...aliases].find((candidate) => process.env[candidate] !== undefined && process.env[candidate] !== "");
    if (runtimeKey) continue;

    const persistedValue = [key, ...aliases]
      .map((candidate) => fileValues.get(candidate))
      .find((value) => value !== undefined && value !== "");
    if (persistedValue !== undefined && (process.env[key] === undefined || process.env[key] === "")) {
      process.env[key] = persistedValue;
    }
  }
}

// Get all config values with their sources
export function getConfigWithSources(options: ConfigSourceOptions = {}): { config: ConfigData; envPath: string } {
  const envPath = options.envPath || findEnvPath();
  const fileValues = parseEnvFile(envPath);
  const containerEnvKeys = options.containerEnvKeys || getOriginalEnvironmentKeys();
  const config: Partial<ConfigData> = {};

  for (const [key, schema] of Object.entries(CONFIG_SCHEMA)) {
    const k = key as ConfigKey;
    const aliases = CONFIG_KEY_ALIASES[key] || [];
    const runtimeKey = [key, ...aliases].find((candidate) => process.env[candidate] !== undefined && process.env[candidate] !== "");
    const canonicalFileValue = fileValues.get(key);
    const legacyFileValue = aliases.map((alias) => fileValues.get(alias)).find((candidate) => candidate !== undefined && candidate !== "");
    const fileValue = canonicalFileValue !== undefined && canonicalFileValue !== "" ? canonicalFileValue : legacyFileValue ?? canonicalFileValue;

    const runtimeValue = runtimeKey ? process.env[runtimeKey] || "" : undefined;

    let value: string;
    let source: "env" | "file" | "default";
    let provenance: ConfigProvenance;
    let locked: boolean;

    if (runtimeKey !== undefined && containerEnvKeys.has(runtimeKey)) {
      // Original container environment variable (canonical key or legacy
      // alias) takes priority and is locked for editing in the UI.
      value = runtimeValue as string;
      source = "env";
      provenance = "CONTAINER_ENV";
      locked = true;
    } else if (fileValue !== undefined) {
      // .env file value
      value = fileValue;
      source = "file";
      provenance = "PERSISTED_DOTENV";
      locked = false;
    } else {
      // Default value
      value = schema.default;
      source = "default";
      provenance = "DEFAULT";
      locked = false;
    }

    config[k] = {
      value,
      source,
      provenance,
      locked,
      schema,
    };
  }

  return { config: config as ConfigData, envPath };
}

// Save config to .env file
export function saveConfigToFile(updates: Record<string, string>): { success: boolean; error?: string; path: string } {
  const envPath = findEnvPath();

  try {
    // Read existing file content or create from template
    let existingContent = "";
    const examplePath = path.join(path.dirname(envPath), ".env.example");

    if (fs.existsSync(envPath)) {
      existingContent = fs.readFileSync(envPath, "utf-8");
    } else if (fs.existsSync(examplePath)) {
      // Use .env.example as template
      existingContent = fs.readFileSync(examplePath, "utf-8");
    }

    // Parse existing content to preserve comments and structure
    const lines = existingContent.split("\n");
    const updatedKeys = new Set<string>();
    const newLines: string[] = [];

    for (const line of lines) {
      const trimmed = line.trim();

      // Keep comments and empty lines as-is
      if (!trimmed || trimmed.startsWith("#")) {
        // Check if this is a commented-out config line that we're updating
        const commentedMatch = trimmed.match(/^#\s*([A-Z_]+)=/);
        if (commentedMatch && updates[commentedMatch[1]] !== undefined) {
          const key = commentedMatch[1];
          const newValue = updates[key];
          // Uncomment and update the value
          if (newValue !== "") {
            newLines.push(`${key}=${newValue}`);
            updatedKeys.add(key);
          } else {
            newLines.push(line); // Keep commented if value is empty
          }
        } else {
          newLines.push(line);
        }
        continue;
      }

      // Parse active config line
      const eqIndex = trimmed.indexOf("=");
      if (eqIndex === -1) {
        newLines.push(line);
        continue;
      }

      const key = trimmed.substring(0, eqIndex).trim();

      if (updates[key] !== undefined) {
        // Update this key
        const newValue = updates[key];
        if (newValue !== "") {
          newLines.push(`${key}=${newValue}`);
        } else {
          // Comment out if value is empty
          newLines.push(`# ${key}=`);
        }
        updatedKeys.add(key);
      } else {
        // Keep existing value
        newLines.push(line);
      }
    }

    // Add any new keys that weren't in the file
    for (const [key, value] of Object.entries(updates)) {
      if (!updatedKeys.has(key) && value !== "") {
        newLines.push(`${key}=${value}`);
      }
    }

    // Publish atomically and keep credentials private on disk.
    const temporaryPath = `${envPath}.tmp.${process.pid}`;
    fs.writeFileSync(temporaryPath, newLines.join("\n"), { mode: 0o600 });
    fs.chmodSync(temporaryPath, 0o600);
    fs.renameSync(temporaryPath, envPath);
    fs.chmodSync(envPath, 0o600);

    return { success: true, path: envPath };
  } catch (err: any) {
    return { success: false, error: err.message, path: envPath };
  }
}

// Check if running in Docker
export function isRunningInDocker(): boolean {
  try {
    // Check for .dockerenv file
    if (fs.existsSync("/.dockerenv")) return true;

    // Check cgroup
    const cgroup = fs.readFileSync("/proc/1/cgroup", "utf-8");
    return cgroup.includes("docker") || cgroup.includes("kubepods");
  } catch {
    return false;
  }
}

// Trigger container restart (for Docker)
export function triggerRestart(): { success: boolean; message: string } {
  if (isRunningInDocker()) {
    // In Docker, we exit and let the restart policy handle it
    console.log(`[${new Date().toISOString()}][config] Triggering restart by exiting process...`);
    setTimeout(() => process.exit(0), 500);
    return { success: true, message: "Container will restart shortly" };
  } else {
    return { success: false, message: "Not running in Docker. Restart manually." };
  }
}
