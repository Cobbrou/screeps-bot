// Vérifie hors du jeu quand un hauler puise au stockage : node test/hauler.test.js
const assert = require('assert');

Object.assign(global, {
  RESOURCE_ENERGY: 'energy', CONTAINER_CAPACITY: 2000, FIND_MY_STRUCTURES: 1,
  STRUCTURE_SPAWN: 'spawn', STRUCTURE_EXTENSION: 'extension', STRUCTURE_TOWER: 'tower',
});
// Modules qui chargent le reste du bot : remplacés par des modules vides.
for (const [name, exports] of Object.entries({
  move: {}, 'roles/mineralHauler': {}, defense: { threats: () => [] }, sources: { depot: (room) => ({ container: room.storage }) },
})) {
  const path = require.resolve(`../src/${name}`);
  require.cache[path] = { id: path, filename: path, loaded: true, exports };
}
const { storageNeeded } = require('../src/roles/hauler');

const store = (energy, capacity) => ({ energy, getCapacity: () => capacity, getFreeCapacity: () => capacity - energy });
const structure = (structureType, free) => ({ id: structureType, structureType, store: store(1000 - free, 1000) });
const creep = (role, memory, energy, capacity) => ({ memory: { role, ...memory }, store: store(energy, capacity) });

// Besoin d'un hauler vide face aux structures `list` et aux autres créeps `others`.
function needed(list, others, threatened) {
  const room = { name: 'W1N1', storage: { store: store(5000, 1000000) }, find: (type, { filter }) => list.filter(filter) };
  const me = creep('hauler', {}, 0, 1200);
  me.pos = { findClosestByRange: (type, { filter }) => list.find(filter) || null };
  global.Game = { creeps: {} };
  [me, ...others].forEach((c, i) => {
    c.room = room;
    Game.creeps[i] = c;
  });
  const result = storageNeeded(me, threatened);
  assert.strictEqual(me.memory.deliverId, undefined);
  return result;
}

const filler = creep('filler', { working: true, deliverId: 'tower' }, 900, 900);
// Rien à remplir, ou tour à qui il manque moins de TOWER_REFILL.
assert.strictEqual(needed([structure('extension', 0)], []), false);
assert.strictEqual(needed([structure('tower', 150)], []), false);
// Personne d'autre pour remplir : le hauler puise au stockage.
assert.strictEqual(needed([structure('tower', 300)], []), true);
// Tour déjà réservée par le filler, ou manque qu'il couvre seul : le hauler reverserait ce qu'il vient de prendre.
assert.strictEqual(needed([structure('tower', 300)], [filler]), false);
assert.strictEqual(needed([structure('tower', 300), structure('extension', 500)], [filler]), false);
// Réservation d'un autre hauler (salle sans filler).
assert.strictEqual(needed([structure('tower', 300)], [creep('hauler', { working: true, deliverId: 'tower' }, 1200, 1200)]), false);
// Manque supérieur à ce que porte le filler, ou hostiles : le hauler aide.
assert.strictEqual(needed([structure('spawn', 300), structure('extension', 1000)], [filler]), true);
assert.strictEqual(needed([structure('tower', 300), structure('extension', 500)], [filler], true), true);

console.log('hauler.test.js : OK');
