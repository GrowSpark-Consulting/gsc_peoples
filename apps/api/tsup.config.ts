import { defineConfig } from 'tsup';

export default defineConfig({
  // Retention jobs, run by an external scheduler (none is configured by this repository):
  //   `purge-documents` (DOC-005) as `node dist/purge-documents.js`,
  //   `purge-ai-conversations` (docs/ai/PRIVACY_AND_RETENTION.md) as `node dist/purge-ai-conversations.js`.
  entry: { server: 'src/server.ts', 'purge-documents': 'src/jobs/purge-documents.ts', 'purge-ai-conversations': 'src/jobs/purge-ai-conversations.ts' },
  format: ['esm'],
  target: 'node22',
  clean: true,
  sourcemap: true,
  // Workspace packages are shipped as TypeScript source, so bundle them in.
  noExternal: [/^@gsc\//],
});
