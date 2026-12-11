// Vérifie hors du jeu quand le spawn se remplit depuis les sources (sources.local) : node test/sources.test.js
const assert = require('assert');

Object.assign(global, {
  CONTAINER_CAPACITY: 2000, RESOURCE_ENERGY: 'energy', FIND_SOURCES: 1, FIND_STRUCTURES: 2, FIND_MY_STRUCTURES: 3,
  LOOK_STRUCTURES: 'structure', STRUCTURE_CONTAINER: 'container', STRUCTURE_LINK: 'link',
});
// Modules qui chargent le reste du bot : remplacés par des modules vides.
for (const name of ['move', 'stats', 'intel', 'defense']) {
  const path = require.resolve(`../src/${name}`);
  require.cache[path] = { id: path, filename: path, loaded: true, exports: {} };
}
const { local } = require('../src/sources');

const path = (n) => Array(n).fill(0);
let time = 0;
// Salle à une source liée : `spawnToSource` et `spawnToHub` cases, `stock` dans le conteneur, avec ou sans mineur.
function check(spawnToSource, spawnToHub, stock, miner) {
  const id = `source${time}`;
  const hub = { structureType: 'link' };
  const links = [hub, { structureType: 'link' }];
  const box = { id: `box${time}`, structureType: 'container', store: { energy: stock }, pos: { findInRange: (type, range, { filter }) => links.filter(filter) } };
  const room = {
    name: `W${time}N1`, storage: {}, controller: { id: 'controller' },
    memory: { plan: { link: [0] }, routes: { [id]: path(spawnToSource), controller: path(spawnToHub) } },
    find: () => [{ id }], lookForAt: () => [hub],
  };
  const source = { id, room, pos: { findInRange: () => [box] } };
  global.Game = {
    time: time++, getObjectById: (k) => (k === id ? source : undefined),
    creeps: miner ? { m: { memory: { role: 'miner', sourceId: id } } } : {},
  };
  return local(room);
}

// W21S25 : sources à 8 cases du spawn, stockage à 60.
assert.strictEqual(check(8, 60, 500, true), true);
// Stockage plus proche que la source : le filler puise au stockage.
assert.strictEqual(check(20, 5, 500, true), false);
// Conteneur engorgé (lien qui ne suit plus) ou source sans mineur : haulers et filler reprennent.
assert.strictEqual(check(8, 60, 1500, true), false);
assert.strictEqual(check(8, 60, 500, false), false);

console.log('sources.test.js : OK');
