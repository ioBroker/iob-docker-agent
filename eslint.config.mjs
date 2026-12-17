import config from '@iobroker/eslint-config';

export default [
    ...config,
    {
        ignores: ['build/', 'node_modules/'],
    },
    {
        // describe() and it() of node:test return promises that the runner awaits
        files: ['test/**/*.ts'],
        rules: {
            '@typescript-eslint/no-floating-promises': 'off',
            'jsdoc/require-jsdoc': 'off',
        },
    },
    {
        languageOptions: {
            parserOptions: {
                projectService: {
                    allowDefaultProject: ['*.mjs'],
                },
                tsconfigRootDir: import.meta.dirname,
            },
        },
    },
];
