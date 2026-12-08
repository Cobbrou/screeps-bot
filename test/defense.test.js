// Vérifie hors du jeu la détection des démanteleurs et de la coupe percée : node test/defense.test.js
const assert = require('assert');

// Constantes du jeu utilisées au chargement de src/defense.js.
Object.assign(global, {
  MOVE: 'move', WORK: 'work', CARRY: 'carry', ATTACK: 'attack', RANGED_ATTACK: 'ranged_attack', HEAL: 'heal', CLAIM: 'claim',
  RAMPART_DECAY_AMOUNT: 300, STRUCTURE_SPAWN: 'spawn', STRUCTURE_TOWER: 'tower', STRUCTURE_STORAGE: 'storage',
  STRUCTURE_TERMINAL: 'terminal', STRUCTURE_WALL: 'constructedWall', STRUCTURE_RAMPART: 'rampart', STRUCTURE_ROAD: 'road',
  STRUCTURE_CONTAINER: 'container', FIND_EXIT: 10, TOWER_OPTIMAL_RANGE: 5, TOWER_FALLOFF_RANGE: 20, TOWER_FALLOFF: 0.75,
  TOWER_POWER_ATTACK: 600, TOWER_ENERGY_COST: 10, HEAL_POWER: 12, RANGED_HEAL_POWER: 4, RESOURCE_ENERGY: 'energy',
  FIND_EXIT_TOP: 1, FIND_EXIT_RIGHT: 3, FIND_EXIT_BOTTOM: 5, FIND_EXIT_LEFT: 7, TERRAIN_MASK_WALL: 1, FIND_MY_SPAWNS: 112,
  TOUGH: 'tough', BOOSTS: { tough: { XGHO2: { damage: 0.3 } }, heal: { LHO2: { heal: 3 } } },
});
const defense = require('../src/defense');

const creep = (owner, parts, x = 10, y = 10) => ({ owner: { username: owner }, body: parts.map((type) => ({ type })), pos: { x, y } });

// Démanteleur joueur (WORK sans CARRY) : dangereux. Mineur ou réparateur de passage (WORK et CARRY) : non.
assert.ok(defense.dangerous(creep('deadlydd', [WORK, WORK, MOVE])));
assert.ok(!defense.dangerous(creep('someone', [WORK, CARRY, MOVE])));
assert.ok(defense.dangerous(creep('Invader', [WORK, CARRY, MOVE])));
assert.ok(defense.dangerous(creep('someone', [RANGED_ATTACK, MOVE])));
assert.ok(!defense.dangerous(creep('someone', [MOVE])));

// Coupe percée : joueur à l'intérieur des murs, ou dans une salle sans coupe ; Invader dedans ou joueur dehors : non.
const cells = new Set([10 * 50 + 10]);
assert.ok(defense.breached(cells, [creep('deadlydd', [WORK, MOVE])]));
assert.ok(!defense.breached(cells, [creep('Invader', [ATTACK, MOVE])]));
assert.ok(!defense.breached(cells, [creep('deadlydd', [WORK, MOVE], 1, 27)]));
assert.ok(defense.breached(null, [creep('deadlydd', [WORK, MOVE])]));
assert.ok(!defense.breached(null, [creep('Invader', [ATTACK, MOVE])]));

// Drainer (18 HEAL, 4 200 PV) à portée 25 de 3 tours (450 dégâts, 234 nets) : au bord de la salle, il ressort
// avant de tomber, les tours gardent leur énergie ; à 20 cases de toute sortie, elles le tuent.
const drainer = (exitRange, owner = 'someone') => ({
  owner: { username: owner }, hits: 4200, body: Array(18).fill({ type: HEAL, hits: 100 }),
  pos: { getRangeTo: (o) => (o === 'exit' ? exitRange : 0), findClosestByRange: () => 'exit' },
});
const towers = [1, 2, 3].map(() => ({ pos: { getRangeTo: () => 25 }, store: { energy: 1000 } }));
const d1 = drainer(1);
assert.ok(!defense.killable(d1, [d1], towers, 0));
const d20 = drainer(20);
assert.ok(defense.killable(d20, [d20], towers, 0));
// Invader au bord de la salle : il ne ressort pas, les tours tirent.
const inv = drainer(1, 'Invader');
assert.ok(defense.killable(inv, [inv], towers, 0));

// Raid du 2026-11-27 : démanteleur à 12 TOUGH XGHO2 et son soigneur à 20 HEAL LHO2 (720 soin/tick), 3 tours à 690 bruts.
// Avec les TOUGH (×0,3), 207 : jamais tuable. Deux gardiens sans boost (2 × 960) : (2 610 × 0,3) - 720 = 63 nets,
// 16 salves avant sa sortie, trop peu. Deux gardiens boostés UH (2 × 1 920) : 639 nets, tué.
const tough = { type: TOUGH, hits: 100, boost: 'XGHO2' };
const breaker = {
  owner: { username: 'deadlydd' }, hits: 5000, body: [...Array(12).fill(tough), ...Array(28).fill({ type: WORK, hits: 100 })],
  pos: { getRangeTo: (o) => (o === 'exit' ? 15 : 0), findClosestByRange: () => 'exit' },
};
const healer = { body: Array(20).fill({ type: HEAL, hits: 100, boost: 'LHO2' }), pos: { getRangeTo: () => 1 } };
const salvo690 = [390, 150, 150].map((d) => ({ pos: { getRangeTo: () => (d === 390 ? 12 : 30) }, store: { energy: 1000 } }));
assert.strictEqual(defense.toughFactor(breaker), 0.3);
assert.strictEqual(defense.toughFactor(creep('x', [TOUGH, MOVE])), 1);
assert.ok(!defense.killable(breaker, [breaker, healer], salvo690, 0));
assert.ok(!defense.killable(breaker, [breaker, healer], salvo690, 1920));
assert.ok(defense.killable(breaker, [breaker, healer], salvo690, 3840));

// Vigilance : RCL 7 et plus, recharge du mode sans échec ou plus aucun en réserve, ou fin dans moins de 1 000 ticks.
const room = (c) => ({ controller: Object.assign({ my: true, level: 7, safeModeAvailable: 3 }, c) });
assert.ok(!defense.vigil(room({})));
assert.ok(defense.vigil(room({ safeModeCooldown: 30000 })));
assert.ok(defense.vigil(room({ safeModeAvailable: 0 })));
assert.ok(!defense.vigil(room({ safeMode: 13000, safeModeCooldown: 43000 })));
assert.ok(defense.vigil(room({ safeMode: 900, safeModeCooldown: 30900 })));
assert.ok(!defense.vigil(room({ level: 6, safeModeCooldown: 30000 })));
// Pied de guerre : recharge en cours (mode sans échec actif compris) au RCL 7 et plus, coupe visée à 2 M au lieu de 500 000.
assert.ok(defense.exposed(room({ safeMode: 13000, safeModeCooldown: 43000 })));
assert.ok(!defense.exposed(room({})));
assert.ok(!defense.exposed(room({ level: 6, safeModeCooldown: 30000 })));
const wall = (c, memory = {}) => ({ structureType: STRUCTURE_WALL, hitsMax: 300e6, room: Object.assign(room(c), { memory }) });
assert.strictEqual(defense.repairTarget(wall({})), 500000);
assert.strictEqual(defense.repairTarget(wall({ safeModeCooldown: 30000 })), 2e6);
// Raid de joueur déjà vu : 2 M gardés après la recharge (brèche du 2026-11-30), pas sous le RCL 7.
assert.strictEqual(defense.repairTarget(wall({}, { besieged: 1 })), 2e6);
assert.strictEqual(defense.repairTarget(wall({ level: 6 }, { besieged: 1 })), 150000);

// Côtés protégés par la coupe : couloir y 25 (le reste en murs naturels), spawn en (25, 25), coupe en x 10 et x 40.
// La case x 10 ne mène qu'à la sortie gauche, x 40 qu'à la droite ; sortie droite calme : x 40 n'est plus montée.
const corridor = {
  name: 'T1',
  memory: { plan: { cut: [10 * 50 + 25, 40 * 50 + 25] } },
  getTerrain: () => ({ get: (x, y) => (y === 25 ? 0 : 1) }),
  find: (type) => (type === FIND_MY_SPAWNS ? [{ pos: { x: 25, y: 25 } }] : []),
};
const sides = defense.cutSides(corridor);
assert.deepStrictEqual([...sides.get(10 * 50 + 25)], [7]);
assert.deepStrictEqual([...sides.get(40 * 50 + 25)], [3]);
assert.strictEqual(defense.quiet(corridor).size, 0);
corridor.memory.quietSides = [3];
assert.deepStrictEqual([...defense.quiet(corridor)], [40 * 50 + 25]);

// Poste des gardiens : coupe en x = 10 sur toute la hauteur, hostiles dehors en x = 1. Le poste est la case intérieure
// la plus proche d'eux à 5 cases au moins de tout le dehors (x <= 9), soit x = 14, hors de portée de leur tir.
global.RoomPosition = function (x, y, roomName) { Object.assign(this, { x, y, roomName }); };
const fort = {
  name: 'W1N1',
  memory: { plan: { cut: Array.from({ length: 50 }, (_, y) => 10 * 50 + y) } },
  find: () => [{ pos: { x: 40, y: 25 } }],
  getTerrain: () => ({ get: () => 0 }),
};
assert.deepStrictEqual({ ...defense.post(fort, [{ pos: { x: 1, y: 25 } }]) }, { x: 14, y: 25, roomName: 'W1N1' });
assert.strictEqual(defense.post(fort, []), undefined);
// Builders : hors des murs interdit seulement sous menace (FIND_HOSTILE_CREEPS, find filtré par dangerous).
global.FIND_HOSTILE_CREEPS = 101;
const shooter = creep('deadlydd', [RANGED_ATTACK], 1, 25);
const besieged = Object.assign({}, fort, {
  find: (type, opts) => (type === FIND_HOSTILE_CREEPS ? [shooter].filter(opts.filter) : fort.find()),
});
assert.ok(defense.unsafe(besieged, { x: 5, y: 25 }));
assert.ok(!defense.unsafe(besieged, { x: 10, y: 25 }));
assert.ok(!defense.unsafe(besieged, { x: 20, y: 25 }));
assert.ok(!defense.unsafe(Object.assign({}, besieged, { find: (type) => (type === FIND_HOSTILE_CREEPS ? [] : fort.find()) }), { x: 5, y: 25 }));

// Postes de tir : même coupe en x = 10, rempart en (10, 25), extension en (11, 24). Démanteleur collé à la coupe en
// (9, 25) : cases intérieures x 11-12 à portée 3 (14, moins l'extension) et le rempart, soit 14. En x = 5 : aucun.
Object.assign(global, { Game: { time: 1 }, FIND_STRUCTURES: 107, OBSTACLE_OBJECT_TYPES: ['extension'] });
const siege = {
  name: 'W2N2',
  memory: fort.memory,
  getTerrain: fort.getTerrain,
  find: (type) => (type === FIND_STRUCTURES ? [
    { structureType: STRUCTURE_RAMPART, my: true, pos: { x: 10, y: 25 } },
    { structureType: 'extension', pos: { x: 11, y: 24 } },
  ] : fort.find()),
};
const spots = defense.firingSpots(siege, { pos: { x: 9, y: 25 } }).map((p) => p.x * 50 + p.y);
assert.strictEqual(spots.length, 14);
assert.ok(spots.includes(10 * 50 + 25) && !spots.includes(11 * 50 + 24) && !spots.includes(10 * 50 + 24));
assert.strictEqual(defense.firingSpots(siege, { pos: { x: 5, y: 25 } }).length, 0);

// Défenseurs : feu seulement sur un hostile collé à la coupe (x = 9) ou dedans, pas à 2 cases (x = 8).
assert.ok(defense.atWall(siege, { x: 9, y: 25 }));
assert.ok(defense.atWall(siege, { x: 20, y: 25 }));
assert.ok(!defense.atWall(siege, { x: 8, y: 25 }));

// Défenseurs voulus seulement si un hostile est dans les murs, un démanteleur collé à la coupe, ou un hostile à portée
// d'un poste de tir hors de portée des tireurs hostiles (safeSpots), ici en y = 40, loin du rempart (10, 25).
const body = (parts) => (t) => parts.filter((p) => p === t).length;
const at = (x, parts, y = 40) => ({
  pos: { x, y, inRangeTo: (p, r) => Math.max(Math.abs(p.x - x), Math.abs(p.y - y)) <= r }, getActiveBodyparts: body(parts),
});
assert.ok(!defense.striking(siege, [at(6, [RANGED_ATTACK]), at(7, [HEAL])]));
assert.ok(!defense.striking(siege, [at(9, [RANGED_ATTACK])]));
assert.ok(defense.striking(siege, [at(7, [RANGED_ATTACK]), at(8, [HEAL])]));
assert.strictEqual(defense.safeSpots(siege, at(8, [HEAL]), [at(7, [RANGED_ATTACK])]).length, 7);
assert.ok(defense.striking(siege, [at(9, [WORK])]));
assert.ok(defense.striking(siege, [at(20, [HEAL])]));

console.log('defense : ok');
