// Vérifie la salle à soutenir hors du jeu : node test/expansion.test.js
const assert = require('assert');

for (const name of ['intel', 'sources', 'defense']) {
  const path = require.resolve(`../src/${name}`);
  require.cache[path] = { id: path, filename: path, loaded: true, exports: {} };
}
const { supported, raided, exposed } = require('../src/expansion');
const intel = require('../src/intel');
Object.assign(global, { CLAIM: 'claim', MOVE: 'move', TOUGH: 'tough', WORK: 'work' });

const room = (name, level, storage, my = true) => ({ name, storage, controller: { my, level } });
const home = room('A', 7, {});
global.Game = { map: { describeExits: () => ({ 3: 'B', 5: 'C', 7: 'D' }) }, rooms: {} };

// Voisines inconnues, d'un autre joueur ou déjà équipées d'un stockage : personne à soutenir.
assert.strictEqual(supported(home), undefined);
Game.rooms = { B: room('B', 3, undefined, false), C: room('C', 4, {}), D: { name: 'D' } };
assert.strictEqual(supported(home), undefined);
// Voisine à nous sans stockage : soutenue, seulement par une salle qui en a un.
Game.rooms.D = room('D', 1);
assert.strictEqual(supported(home).name, 'D');
assert.strictEqual(supported(room('A', 7)), undefined);

// Salle passée par des hostiles armés : soutien suspendu 1 500 ticks après leur départ ; un claimer seul ne compte pas.
const young = { memory: {} };
const hostile = (...types) => ({ body: types.map((type) => ({ type })) });
intel.threats = () => [hostile(CLAIM, MOVE)];
Game.time = 1000;
assert.ok(!raided(young));
intel.threats = () => [hostile(WORK, MOVE)];
assert.ok(raided(young));
intel.threats = () => [];
Game.time = 2499;
assert.ok(raided(young));
Game.time = 2500;
assert.ok(!raided(young));

// Cible à 2 salles ou moins d'une salle d'un autre joueur : écartée ; à 3 : gardée.
Game.map.getRoomLinearDistance = (a, b) => ({ 'E22S3:E24S3': 2, 'E22S3:E25S5': 3 })[a + ':' + b];
assert.ok(exposed('E24S3', ['E22S3']));
assert.ok(!exposed('E25S5', ['E22S3']));
assert.ok(!exposed('E24S3', []));

// Voisinage inexploré : W22S29 attend l'éclaireur tant que W21S29 (RCL 8 de Mirroar) n'a pas d'intel. Autoroutes
// (W20, S30) et salles à keepers (W24S26…) ne comptent pas. Côté E : E2S2 voit E0 et S0 (autoroutes) à E4S4.
const unscouted = require('../src/expansion').unscouted;
intel.keeperRoom = (n) => /^W2[4-6]S2[4-6]$/.test(n);
let seen = new Set();
intel.get = (n) => (seen.has(n) ? {} : undefined);
const around = (c, r) => { const out = []; for (let x = c[0] - r; x <= c[0] + r; x++) for (let y = c[1] - r; y <= c[1] + r; y++) out.push(`W${x}S${y}`); return out; };
seen = new Set(around([22, 29], 2).filter((n) => n !== 'W21S29'));
assert.ok(unscouted('W22S29'));
seen.add('W21S29');
assert.ok(!unscouted('W22S29'));
seen = new Set([1, 2, 3, 4].flatMap((x) => [1, 2, 3, 4].map((y) => `E${x}S${y}`)));
assert.ok(!unscouted('E2S2'));
seen.delete('E1S1');
assert.ok(unscouted('E2S2'));

console.log('expansion : ok');
