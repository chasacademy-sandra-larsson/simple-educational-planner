// ESLint för backend-paketet. Körs med `npm run lint` här i server/
// (rotens Next.js-lint ignorerar server/ — varje paket lintar sitt eget).
import tseslint from 'typescript-eslint';

export default tseslint.config(
    { ignores: ['dist/**', 'drizzle/**', 'node_modules/**'] },
    ...tseslint.configs.recommended,
    {
        rules: {
            // Understreck-prefix = medvetet oanvänd (t.ex. Express-felhanterarens
            // fjärde parameter); rest-syskon används för att plocka bort fält
            '@typescript-eslint/no-unused-vars': ['error', {
                argsIgnorePattern: '^_',
                varsIgnorePattern: '^_',
                caughtErrorsIgnorePattern: '^_',
                ignoreRestSiblings: true,
            }],
        },
    },
);
