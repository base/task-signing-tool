export default {
  preset: 'ts-jest',
  testEnvironment: 'node',
  extensionsToTreatAsEsm: ['.ts'],
  testMatch: ['**/__tests__/**/*.test.ts', '**/__tests__/**/*.test.js'],
  transform: {
    '^.+\\.tsx?$': [
      'ts-jest',
      {
        useESM: true,
      },
    ],
  },
  moduleNameMapper: {
    '^(\\.{1,2}/.*)\\.js$': '$1',
    '^@/(.*)$': '<rootDir>/src/$1',
  },
  modulePathIgnorePatterns: ['/dist/'],
  testPathIgnorePatterns: ['/node_modules/', '/dist/'],
  roots: ['<rootDir>'],
  modulePaths: ['<rootDir>'],
  moduleDirectories: ['node_modules', '<rootDir>'],
  // Scope coverage to in-process Node-tested source and scripts.
  // Excludes React/DOM client paths (testEnvironment: 'node') and top-level
  // CLI entrypoints exercised via subprocesses or thin wrappers.
  collectCoverageFrom: [
    'src/**/*.ts',
    'scripts/**/*.ts',
    '!src/components/**',
    '!src/hooks/**',
    '!scripts/check-overrides.ts',
    '!scripts/genValidationFile.ts',
    '!**/*.d.ts',
    '!**/__tests__/**',
  ],
};
