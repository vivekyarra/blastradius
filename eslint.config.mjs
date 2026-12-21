import { defineConfig, globalIgnores } from 'eslint/config';
import tseslint from 'typescript-eslint';

export default defineConfig(
  globalIgnores(['dist/', 'coverage/', 'runs/', '.blastradius/', '.ref/']),
  {
    files: ['**/*.ts'],
    extends: [tseslint.configs.recommended],
  },
);
