'use strict';

const fs = require('fs');
const commonjs = require('@rollup/plugin-commonjs');
const screeps = require('rollup-plugin-screeps');

const SECRETS_FILE = 'secrets.json';
const hasSecrets = fs.existsSync(SECRETS_FILE);
// Le déploiement n'a lieu qu'avec `npm run deploy` / `npm run watch` (variable DEPLOY).
const deploy = Boolean(process.env.DEPLOY);
// Serveur de saison (variable SEASON) : mêmes identifiants, API sous /season.
const season = Boolean(process.env.SEASON);

if (deploy && !hasSecrets) {
  console.warn(`[screeps] ${SECRETS_FILE} introuvable : build seul, aucun envoi.`);
}

module.exports = {
  input: 'src/main.js',
  output: {
    file: 'dist/main.js',
    format: 'cjs',
    exports: 'auto',
  },
  plugins: [
    commonjs(),
    screeps({
      config: hasSecrets ? { ...JSON.parse(fs.readFileSync(SECRETS_FILE, 'utf8')), ...(season && { path: '/season' }) } : undefined,
      dryRun: !(deploy && hasSecrets),
    }),
  ],
};
