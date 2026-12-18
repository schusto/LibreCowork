// COW-91: single source of truth for MM embeddings config.
//
// The yaml `memory.mm.embeddings` block in librechat.yaml wins for every
// consumer (route, MCP server, harnessSupervisor). The env vars
// MM_EMBEDDINGS_ENABLED / MM_EMBED_MODEL are a DEPRECATED FALLBACK, honored
// only when the yaml block is absent. Neither => source 'none', config null
// (callers keep today's default-off behavior).
//
// Contract (mirrors scripts/mm-admin.js resolveConfig, minus the stderr
// printing and the MM_ADMIN_CONFIG env, which is CLI-specific):
//   resolveEmbeddingsConfigFromYaml({ env, configPath })
//     -> { config, source: 'yaml'|'env'|'none', deprecationWarning, warnings }
// Never throws on any input; degradation reasons land in `warnings`.

const fs = require('fs');

// js-yaml resolves from /app/node_modules in the container; on the host repo
// fall back to the repo's node_modules (same shape as mm-admin.js loadYaml).
function loadYaml() {
  try {
    return require('js-yaml');
  } catch (_e) {
    return require('/Users/erik/proj/cowork/LibreCowork/node_modules/js-yaml');
  }
}

const DEFAULT_CONFIG_PATH = '/app/librechat.yaml';

function resolveEmbeddingsConfigFromYaml(opts = {}) {
  const env = opts.env || process.env;
  const warnings = [];
  const configPath = opts.configPath || env.MM_MEMORY_YAML || DEFAULT_CONFIG_PATH;

  // 1. Try the yaml. Missing/unreadable/non-object => treat yaml as ABSENT.
  let yamlEmb = null;
  try {
    const yaml = loadYaml();
    const parsed = yaml.load(fs.readFileSync(configPath, 'utf8'));
    if (parsed && typeof parsed === 'object') {
      const emb = parsed.memory && parsed.memory.mm && parsed.memory.mm.embeddings;
      if (emb && typeof emb === 'object') yamlEmb = emb;
    } else {
      warnings.push(
        `WARNING: ${configPath} parsed to a non-object; treating yaml embeddings block as absent.`,
      );
    }
  } catch (e) {
    warnings.push(
      `WARNING: could not read config ${configPath} (${e.message}); treating yaml embeddings block as absent.`,
    );
  }

  // 2. yaml wins WHOLLY: an explicit enabled: false stays off; env must not
  //    rescue it. model/baseUrl pass through when they are strings.
  if (yamlEmb) {
    const embeddings = { enabled: yamlEmb.enabled === true };
    if (typeof yamlEmb.model === 'string') embeddings.model = yamlEmb.model;
    if (typeof yamlEmb.baseUrl === 'string') embeddings.baseUrl = yamlEmb.baseUrl;
    return {
      config: { memory: { mm: { embeddings } } },
      source: 'yaml',
      deprecationWarning: null,
      warnings,
    };
  }

  // 3. yaml block absent + env set (any value; 'true' or not — the toggle is
  //    "env governs") => deprecated env fallback.
  if (env.MM_EMBEDDINGS_ENABLED !== undefined) {
    return {
      config: {
        memory: {
          mm: {
            embeddings: {
              enabled: env.MM_EMBEDDINGS_ENABLED === 'true',
              ...(env.MM_EMBED_MODEL ? { model: env.MM_EMBED_MODEL } : {}),
            },
          },
        },
      },
      source: 'env',
      deprecationWarning:
        'MM_EMBEDDINGS_ENABLED/MM_EMBED_MODEL env vars are deprecated; ' +
        'add the memory.mm.embeddings block to librechat.yaml ' +
        '(env fallback will be removed in a future release)',
      warnings,
    };
  }

  // 4. Neither => callers keep today's default-off behavior.
  return { config: null, source: 'none', deprecationWarning: null, warnings };
}

module.exports = { resolveEmbeddingsConfigFromYaml };
