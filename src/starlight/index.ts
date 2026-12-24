import type { StarlightPlugin } from '@astrojs/starlight/types';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';
import notebooks, { type Options } from '../notebooks/index.js';

const require = createRequire(import.meta.url);

export type StarlightNotebookOptions = Options;

/** Consumer-owned Starlight with the same MyST compiler as plain Astro. */
export default function starlightNotebooks(options: StarlightNotebookOptions = {}): StarlightPlugin {
  return { name: 'astro-myst-notebooks/starlight', hooks: {
    'config:setup': ({ config, updateConfig, addIntegration }) => {
      updateConfig({
        customCss: [require.resolve('katex/dist/katex.min.css'), fileURLToPath(new URL('../notebooks/style.css', import.meta.url)),
          ...(config.customCss ?? [])],
        components: { ...config.components,
        PageTitle: config.components?.PageTitle ?? 'astro-myst-notebooks/starlight/PageTitle.astro' } });
      addIntegration(notebooks(options));
    },
  } };
}
