const move = require('./move');
const stats = require('./stats');
const intel = require('./intel');
const defense = require('./defense');

// Attente maximale (en ticks) de la régénération d'une source avant d'aller récolter ailleurs.
const AWAY_MIN_WAIT = 100;
// Énergie dans le conteneur d'une source liée au-delà de laquelle son lien ne suit plus : les haulers y reviennent.
const HAUL_BACKLOG = CONTAINER_CAPACITY / 2;
// Nombre maximal de créeps partis récolter dans une même salle voisine, par source de cette salle.
const AWAY_PER_SOURCE = 2;
// Ticks consécutifs sans case libre autour de la source avant d'aller récolter ailleurs.
const AWAY_BLOCKED_TICKS = 20;
// Retrait minimal dans un conteneur ou le stockage : en dessous, le créep récolte lui-même.
const MIN_WITHDRAW = 100;
// RCL minimal pour aller récolter ailleurs : avant, les corps portent trop peu pour rentabiliser le trajet.
// Sauf dans une salle à une seule source : encombrée dès le début, elle a besoin de ses voisines quel que soit le RCL.
const AWAY_MIN_RCL = 4;
// Ticks entre deux recherches de conteneur ou de stockage quand le créep n'en a pas trouvé.
const WITHDRAW_SCAN_INTERVAL = 10;

// Ticks consécutifs sans gagner d'énergie (file d'attente, source vide, mineur lent) avant de partir travailler
// avec la charge partielle, si elle atteint STALL_MIN_LOAD de la capacité (en dessous, le trajet ne vaut pas le coup).
const STALL_TICKS = 5;
const STALL_MIN_LOAD = 0.25;

// Identifiants des sources par salle et du conteneur de chaque source, gardés jusqu'au reset du global.
const sourceIds = {};
const containerIds = {};
// Nombre de cases praticables autour de chaque source, avec le tick du calcul.
const spotCounts = {};
// Énergie portée au dernier tick de récolte de chaque créep, hors `Memory` comme dans move.js.
const lastFill = {};

// Vrai si le créep porte une charge utile mais n'en gagne plus depuis STALL_TICKS ticks.
function stalled(creep) {
  const energy = creep.store[RESOURCE_ENERGY];
  const last = lastFill[creep.name];
  const n = last && last.time === Game.time - 1 && last.energy === energy ? last.n + 1 : 0;
  lastFill[creep.name] = { energy, time: Game.time, n };
  return n >= STALL_TICKS && energy >= creep.store.getCapacity() * STALL_MIN_LOAD;
}

// Oublie un créep mort.
function forget(name) {
  delete lastFill[name];
}

// Sources de la salle, sans relancer `find` à chaque tick.
function list(room) {
  if (!sourceIds[room.name]) sourceIds[room.name] = room.find(FIND_SOURCES).map((s) => s.id);
  return sourceIds[room.name].map((id) => Game.getObjectById(id)).filter(Boolean);
}

// Cases praticables adjacentes à la source (ni mur naturel, ni structure bloquante) : autant de créeps au plus
// peuvent la récolter en même temps. Recalculé une fois par tick : des structures peuvent apparaître ou disparaître.
function spots(source) {
  const cached = spotCounts[source.id];
  if (cached && cached.time === Game.time) return cached.n;
  const terrain = source.room.getTerrain();
  const { x, y } = source.pos;
  const blocked = new Set(source.room.lookForAtArea(LOOK_STRUCTURES, y - 1, x - 1, y + 1, x + 1, true)
    .filter((o) => OBSTACLE_OBJECT_TYPES.includes(o.structure.structureType))
    .map((o) => o.x * 50 + o.y));
  let n = 0;
  for (let dx = -1; dx <= 1; dx++) {
    for (let dy = -1; dy <= 1; dy++) {
      if ((dx || dy) && terrain.get(x + dx, y + dy) !== TERRAIN_MASK_WALL && !blocked.has((x + dx) * 50 + y + dy)) n++;
    }
  }
  spotCounts[source.id] = { time: Game.time, n };
  return n;
}

// Attribue au créep la source de sa salle qui a le moins de créeps assignés,
// en préférant les sources sans mineur.
function assign(creep) {
  const counts = {};
  for (const name in Game.creeps) {
    const id = Game.creeps[name].memory.sourceId;
    if (id) counts[id] = (counts[id] || 0) + 1;
  }
  const roomSources = list(creep.room);
  const unmined = roomSources.filter((s) => !mined(s));
  const pool = unmined.length ? unmined : roomSources;
  pool.sort((a, b) => (counts[a.id] || 0) - (counts[b.id] || 0));
  if (pool.length) creep.memory.sourceId = pool[0].id;
}

// Conteneur à portée `range` de la cible (adjacent pour une source, portée 2 pour le contrôleur), s'il est construit.
function container(target, range = 1) {
  let found = containerIds[target.id] && Game.getObjectById(containerIds[target.id]);
  if (!found) {
    found = target.pos.findInRange(FIND_STRUCTURES, range, {
      filter: (s) => s.structureType === STRUCTURE_CONTAINER,
    })[0];
    if (found) containerIds[target.id] = found.id;
  }
  return found;
}

// Case où un mineur attend que le conteneur de sa source se libère (le mineur qu'il remplace s'y tient encore) :
// voisine du conteneur et de la source, il y récolte en attendant et prend la place en un pas.
// Sa case actuelle si elle convient (il ne bouge plus), sinon une case sans créep, hors route de préférence
// (laissée aux transporteurs). undefined s'il n'y en a aucune.
function waitSpot(creep, sourcePos, box) {
  const room = box.room;
  const terrain = room.getTerrain();
  const spots = [];
  for (let dx = -1; dx <= 1; dx++) {
    for (let dy = -1; dy <= 1; dy++) {
      const x = box.pos.x + dx;
      const y = box.pos.y + dy;
      if (x < 1 || x > 48 || y < 1 || y > 48 || terrain.get(x, y) === TERRAIN_MASK_WALL
        || Math.max(Math.abs(x - sourcePos.x), Math.abs(y - sourcePos.y)) !== 1) continue;
      const structures = room.lookForAt(LOOK_STRUCTURES, x, y);
      if (structures.some((s) => OBSTACLE_OBJECT_TYPES.includes(s.structureType))) continue;
      const pos = new RoomPosition(x, y, room.name);
      if (creep.pos.isEqualTo(pos)) return pos;
      if (pos.lookFor(LOOK_CREEPS).length) continue;
      spots.push({ pos, road: structures.some((s) => s.structureType === STRUCTURE_ROAD) });
    }
  }
  spots.sort((a, b) => a.road - b.road);
  return spots.length ? spots[0].pos : undefined;
}

// Dépôt d'énergie des upgraders, au hub du contrôleur (room.memory.plan.hub, portée 2) : le stockage du hub
// s'il est construit, sinon le conteneur du hub, sinon sa case, où les haulers posent l'énergie au sol.
// `container` : la structure où puiser (conteneur ou stockage), absente pour le tas au sol.
// Existe dès le RCL 1 ; undefined tant que le planner n'a pas calculé le plan (ou sans hub possible).
function depot(room) {
  const hub = room.memory.plan && room.memory.plan.hub;
  if (!hub) return undefined;
  const storage = room.storage;
  if (storage && storage.pos.x * 50 + storage.pos.y === hub.storage) return { pos: storage.pos, container: storage };
  const pos = new RoomPosition(Math.floor(hub.container / 50), hub.container % 50, room.name);
  const box = pos.lookFor(LOOK_STRUCTURES).find((s) => s.structureType === STRUCTURE_CONTAINER);
  return box ? { pos, container: box } : { pos };
}

// Lien construit sur la case k (x * 50 + y) de room.memory.plan.link, ou undefined.
// Le premier lien du plan est celui du hub (récepteur, vidé par les upgraders), les suivants ceux des sources.
function planLink(room, i) {
  const k = room.memory.plan && room.memory.plan.link && room.memory.plan.link[i];
  if (k === undefined) return undefined;
  return room.lookForAt(LOOK_STRUCTURES, Math.floor(k / 50), k % 50).find((s) => s.structureType === STRUCTURE_LINK);
}

// Premier spawn de la salle, celui du plan : l'ordre de find n'est pas garanti avec plusieurs spawns, et le damier,
// les routes et les trajets partent de lui.
function mainSpawn(room) {
  const spawns = room.find(FIND_MY_SPAWNS);
  const k = room.memory.plan && room.memory.plan.spawn && room.memory.plan.spawn[0];
  return spawns.find((s) => s.pos.x * 50 + s.pos.y === k) || spawns[0];
}

function hubLink(room) {
  return planLink(room, 0);
}

// Lien construit à côté du conteneur de la source (hors lien du hub), ou undefined.
function sourceLink(source) {
  const box = container(source);
  const hub = hubLink(source.room);
  return box && box.pos.findInRange(FIND_MY_STRUCTURES, 1, {
    filter: (s) => s.structureType === STRUCTURE_LINK && s !== hub,
  })[0];
}

// Vrai si le lien de la source (et celui du hub) absorbe sa récolte : aucun hauler à y envoyer ni à prévoir.
// Faux dès que son conteneur s'engorge (mineur sans CARRY, lien du hub jamais vidé).
function linked(source) {
  return !!sourceLink(source) && !!hubLink(source.room) && container(source).store[RESOURCE_ENERGY] <= HAUL_BACKLOG;
}

// Vrai si le spawn et les extensions se remplissent aux conteneurs des sources, plus proches du spawn que le stockage :
// un petit hauler y suffit (spawner), les liens portent le reste au stockage (upgrader.run). Sources toutes liées et
// minées ; faux dès qu'un conteneur s'engorge (linked) ou qu'un mineur manque : haulers et filler reprennent.
// Le 2026-12-11 sur W21S25 (sources à 8 cases du spawn, stockage à 60), haulers et filler coûtaient 44 600 d'énergie
// par jour pour porter l'énergie au stockage et l'en ramener.
function local(room) {
  const routes = room.memory.routes || {};
  const hub = room.controller && routes[room.controller.id];
  if (!room.storage || !hub || !hubLink(room)) return false;
  return list(room).every((s) => routes[s.id] && routes[s.id].length < hub.length && linked(s) && mined(s));
}

// Vrai si ce tas est le dépôt des upgraders : la case du dépôt tant qu'il n'a pas de conteneur (avant le conteneur du hub).
// Le reste de l'énergie au sol près du contrôleur est à ramasser : avec le stockage, les upgraders ne prennent plus
// rien au sol, et les remboursements des créeps recyclés au spawn voisin s'y perdaient (833 en 44,24 sur E25S3, 2026-11-27).
function depotReserved(r) {
  const d = depot(r.room);
  return Boolean(d && !d.container && r.pos.isEqualTo(d.pos));
}

// Énergie posée au sol sur la case du dépôt, ou undefined.
function depotPile(d) {
  return d.pos.lookFor(LOOK_RESOURCES).find((r) => r.resourceType === RESOURCE_ENERGY);
}

// Sources occupées par un mineur vivant, recalculées une fois par tick.
let minedTick = -1;
let minedIds = new Set();

// Vrai si un mineur travaille sur cette source : il pose l'énergie dans son conteneur, ou au sol s'il n'y en a pas.
function mined(source) {
  if (minedTick !== Game.time) {
    minedTick = Game.time;
    minedIds = new Set(Object.values(Game.creeps)
      .filter((c) => c.memory.role === 'miner').map((c) => c.memory.sourceId));
  }
  return minedIds.has(source.id);
}

// Vrai si la source ne peut pas servir le créep avant longtemps : vide pour plus de AWAY_MIN_WAIT ticks,
// ou toutes ses cases adjacentes praticables occupées par d'autres créeps pendant AWAY_BLOCKED_TICKS ticks.
function unavailable(creep, source) {
  if (source.energy === 0 && source.ticksToRegeneration > AWAY_MIN_WAIT) return true;
  if (creep.pos.isNearTo(source)) {
    delete creep.memory.blocked;
    return false;
  }
  const terrain = source.room.getTerrain();
  const { x, y } = source.pos;
  const occupied = new Set(source.room.lookForAtArea(LOOK_CREEPS, y - 1, x - 1, y + 1, x + 1, true)
    .map((o) => o.x * 50 + o.y));
  for (let dx = -1; dx <= 1; dx++) {
    for (let dy = -1; dy <= 1; dy++) {
      if (terrain.get(x + dx, y + dy) !== TERRAIN_MASK_WALL && !occupied.has((x + dx) * 50 + y + dy)) {
        delete creep.memory.blocked;
        return false;
      }
    }
  }
  creep.memory.blocked = (creep.memory.blocked || 0) + 1;
  if (creep.memory.blocked < AWAY_BLOCKED_TICKS) return false;
  delete creep.memory.blocked;
  return true;
}

// Récolte dans la salle voisine notée dans `creep.memory.away` ; l'oublie si elle devient dangereuse.
function harvestAway(creep) {
  const away = creep.memory.away;
  // Sur place, le créep signale lui-même les hostiles et la salle prise ou réservée : intel.safe le fera repartir.
  if (creep.room.name === away.to) intel.watch(creep.room);
  if (!intel.safe(away.to)) {
    delete creep.memory.away;
    return;
  }
  if (creep.room.name !== away.to) {
    move.to(creep, new RoomPosition(25, 25, away.to), { range: 22 });
    return;
  }
  const source = creep.pos.findClosestByRange(FIND_SOURCES_ACTIVE);
  if (source) harvestSource(creep, source);
  // Aucune source active : il quitte quand même la case de sortie, où le moteur le renverrait d'où il vient à chaque tick.
  else if (!creep.pos.inRangeTo(25, 25, 22)) move.to(creep, new RoomPosition(25, 25, away.to), { range: 22 });
}

// Salle voisine sûre qui a encore de la place pour un créep de plus, ou undefined.
function awayRoom(room) {
  const counts = {};
  for (const name in Game.creeps) {
    const away = Game.creeps[name].memory.away;
    if (away) counts[away.to] = (counts[away.to] || 0) + 1;
  }
  return Object.values(Game.map.describeExits(room.name) || {})
    .find((name) => intel.safe(name) && (counts[name] || 0) < (intel.get(name).sources || 0) * AWAY_PER_SOURCE);
}

// Fait récolter le créep sur sa source attribuée.
// Dans nos salles à partir du RCL AWAY_MIN_RCL (ou dès le RCL 1 avec une seule source), si cette source est indisponible,
// il part récolter dans une salle voisine sûre qui a de la place. Les harvesters restent toujours sur leur source : ils remplissent le spawn.
function harvest(creep) {
  // Bloqué avec de l'énergie : il part la dépenser au lieu d'attendre d'être plein (effet au tick suivant).
  if (stalled(creep)) {
    creep.memory.working = true;
    return;
  }
  if (creep.memory.away) return harvestAway(creep);
  if (!creep.memory.sourceId) assign(creep);
  const source = Game.getObjectById(creep.memory.sourceId);
  if (!source) {
    delete creep.memory.sourceId;
    return;
  }
  const controller = creep.room.controller;
  const canLeave = controller && controller.my && (controller.level >= AWAY_MIN_RCL || list(creep.room).length < 2);
  // Source tenue par un mineur : on puise dans son conteneur, ou on ramasse ce qu'il a posé au sol,
  // au lieu de lui prendre la place.
  if (mined(source)) {
    const box = container(source);
    if (box && box.store[RESOURCE_ENERGY] > 0) {
      if (creep.withdraw(box, RESOURCE_ENERGY) === ERR_NOT_IN_RANGE) move.to(creep, box);
      return;
    }
    const pile = source.pos.findInRange(FIND_DROPPED_RESOURCES, 1, {
      filter: (r) => r.resourceType === RESOURCE_ENERGY,
    })[0];
    if (pile) {
      if (creep.pickup(pile) === ERR_NOT_IN_RANGE) move.to(creep, pile);
      return;
    }
    const to = creep.memory.role !== 'harvester' && canLeave && awayRoom(creep.room);
    if (to) {
      creep.memory.away = { from: creep.room.name, to };
      return harvestAway(creep);
    }
    // Rien à prendre : on attend à l'écart que le mineur produise.
    stepAway(creep);
    return;
  }
  if (creep.memory.role !== 'harvester' && canLeave && unavailable(creep, source)) {
    const to = awayRoom(creep.room);
    if (to) {
      creep.memory.away = { from: creep.room.name, to };
      return harvestAway(creep);
    }
  }
  harvestSource(creep, source);
}

// Ramène dans sa salle un créep parti récolter ailleurs. Vrai tant qu'il est en route.
function goBack(creep) {
  const away = creep.memory.away;
  if (!away) return false;
  if (creep.room.name !== away.from) {
    move.to(creep, new RoomPosition(25, 25, away.from), { range: 22 });
    return true;
  }
  delete creep.memory.away;
  return false;
}

// Récolte la source en comptant l'énergie extraite ; s'en approche si elle est hors de portée.
function harvestSource(creep, source) {
  const result = creep.harvest(source);
  if (result === OK) stats.recordHarvest(creep, source);
  else if (result === ERR_NOT_IN_RANGE) move.to(creep, source);
}

// Écarte d'une case le créep collé à une source pour libérer la place aux récolteurs.
// Utile quand il travaille sur place (ex. : construire le conteneur de la source sur lequel il se tient).
function stepAway(creep) {
  const near = list(creep.room).filter((s) => creep.pos.isNearTo(s));
  if (!near.length) return;
  const result = PathFinder.search(creep.pos, near.map((s) => ({ pos: s.pos, range: 2 })), { flee: true, maxRooms: 1 });
  if (result.path.length) move.step(creep, creep.pos.getDirectionTo(result.path[0]));
}

// Ramasse l'énergie au sol (tas d'au moins 50) ; sinon prend dans un conteneur ou le stockage s'il en reste assez
// (retrait partiel accepté) ; récolte sinon. L'énergie au sol passe en premier : elle se perd si personne ne la ramasse.
// La réserve est gardée en mémoire tant qu'elle suffit ; sans réserve, la salle n'est fouillée
// qu'une fois tous les WITHDRAW_SCAN_INTERVAL ticks.
// Comme le conteneur du contrôleur, le tas du dépôt (depotReserved) est réservé aux upgraders.
// Tas hors des murs sous menace (defense.unsafe) ignorés : le 2026-11-30, un builder d'E25S3 est sorti par le rempart
// 16,14 ramasser l'énergie en 15,11 et y a été tué par deadlydd.
function collect(creep) {
  const pile = creep.pos.findClosestByRange(FIND_DROPPED_RESOURCES, {
    filter: (r) => r.resourceType === RESOURCE_ENERGY && r.amount >= 50
      && !depotReserved(r) && !defense.unsafe(creep.room, r.pos) && move.reachable(creep, r),
  });
  if (pile) {
    if (creep.pickup(pile) === ERR_NOT_IN_RANGE) move.to(creep, pile);
    return;
  }
  const need = Math.min(creep.store.getFreeCapacity(RESOURCE_ENERGY), MIN_WITHDRAW);
  // Le conteneur du contrôleur est réservé aux upgraders.
  const reserved = creep.room.controller && container(creep.room.controller, 2);
  let store = Game.getObjectById(creep.memory.withdrawId);
  if (!store || store === reserved || store.store[RESOURCE_ENERGY] < need) {
    if (!store && Game.time - (creep.memory.withdrawScan || 0) < WITHDRAW_SCAN_INTERVAL) return harvest(creep);
    store = creep.pos.findClosestByRange(FIND_STRUCTURES, {
      filter: (s) => (s.structureType === STRUCTURE_CONTAINER || s.structureType === STRUCTURE_STORAGE)
        && s !== reserved && s.store[RESOURCE_ENERGY] >= need,
    });
    creep.memory.withdrawId = store ? store.id : undefined;
    creep.memory.withdrawScan = Game.time;
  }
  if (!store) return harvest(creep);
  if (creep.withdraw(store, RESOURCE_ENERGY) === ERR_NOT_IN_RANGE) move.to(creep, store);
}

// Où puiser au pied d'une source : le tas (il se perd), sauf s'il rapporte moins que le conteneur. Conteneur plein,
// la récolte déborde au sol : ce tas de quelques points, repris tick après tick, remplirait le créep à 10/tick,
// alors qu'un retrait le remplit d'un coup. Undefined s'il n'y a rien à prendre.
function pickFrom(pile, box, free) {
  const inBox = box ? box.store[RESOURCE_ENERGY] : 0;
  if (pile && pile.amount >= Math.min(free, inBox)) return pile;
  return inBox ? box : undefined;
}

module.exports = { list, spots, container, waitSpot, depot, depotPile, depotReserved, mainSpawn, hubLink, sourceLink, linked, local, HAUL_BACKLOG, harvest, harvestSource, collect, goBack, stepAway, forget, pickFrom };
