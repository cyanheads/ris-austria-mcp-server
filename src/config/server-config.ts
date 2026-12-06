/**
 * @fileoverview Server-specific environment configuration for ris-austria-mcp-server.
 * Every variable is optional — the RIS OGD API is keyless.
 * @module config/server-config
 */

import { z } from '@cyanheads/mcp-ts-core';
import { parseEnvConfig } from '@cyanheads/mcp-ts-core/config';

/**
 * An http(s) URL on any host. `z.httpUrl()` would also require a domain-shaped hostname and
 * refuse the loopback, IPv6, and single-label hosts a local mirror or proxy is reached on.
 */
const httpBaseUrl = () => z.url({ protocol: /^https?$/ });

const ServerConfigSchema = z.object({
  apiBaseUrl: httpBaseUrl()
    .default('https://data.bka.gv.at/ris/api/v2.6')
    .describe('RIS OGD REST API base URL (http or https).'),
  contentBaseUrl: httpBaseUrl()
    .default('https://ogd.ris.bka.gv.at')
    .describe(
      'RIS document content host that rendition URLs are constructed on and every document is fetched from. The default serves automated clients; https://www.ris.bka.gv.at answers them with a bot-check page. document_url accepts its origin alongside the two RIS content origins, https://www.ris.bka.gv.at and https://ogd.ris.bka.gv.at.',
    ),
  contact: z
    .string()
    .optional()
    .describe(
      'Contact string appended to the User-Agent (RIS netiquette asks integrators to be identifiable).',
    ),
  foldInputSpellings: z
    .stringbool()
    .default(true)
    .describe(
      'Fold common input spellings before querying — a court or application code in any letter case, a state by its German or English name, or a leading §/Art./Anl. prefix on ris_search_legislation section_from/section_to. false restores strict handling for every such field.',
    ),
});

export type ServerConfig = z.infer<typeof ServerConfigSchema>;

let _config: ServerConfig | undefined;

/**
 * Lazily parse and cache the server config from the environment.
 * Lazy so Workers-style runtimes can inject env vars before first use; `setup()` reads it once
 * so a bad value fails startup.
 */
export function getServerConfig(): ServerConfig {
  _config ??= parseEnvConfig(ServerConfigSchema, {
    apiBaseUrl: 'RIS_API_BASE_URL',
    contentBaseUrl: 'RIS_CONTENT_BASE_URL',
    contact: 'RIS_CONTACT',
    foldInputSpellings: 'RIS_FOLD_INPUT_SPELLINGS',
  });
  return _config;
}
