const move = require('../move');
const planner = require('../planner');
const sources = require('../sources');
const upgraders = require('./upgrader');
const defense = require('../defense');

// Chantier prioritaire de la salle : spawn et tour d'abord (vitaux), puis le plus ancien (premier passage
// du planner qui l'a vu, Memory.sites ; pas encore vu = le plus récent), puis l'ordre de construction du planner
// (planner.priority), puis le moins de travail restant. Un vieux chantier peu prioritaire (mur) n'attend plus
// derrière les nouveaux. Tous les builders y vont ensemble : chaque structure est finie au plus vite.
const VITAL = [STRUCTURE_SPAWN, STRUCTURE_TOWER];

function target(room, sites) {
  const seen = Memory.sites || {};
  const key = (s) => [VITAL.includes(s.structureType) ? 0 : 1, seen[s.id] || Game.time,
    planner.priority(room, s.structureType), s.progressTotal - s.progress];
  const before = (a, b) => a[0] - b[0] || a[1] - b[1] || a[2] - b[2] || a[3] - b[3];
  return sites.reduce((best, s) => (!best || before(key(s), key(best)) < 0 ? s : best), undefined);
}

// Sous cette part de ses points de vie, une structure est réparée avant toute construction (usure, decay).
const URGENT_RATIO = 0.5;
// Hors chantier, une structure est réparée sous cette part de ses points de vie : l'usure normale d'une route
// (100 PV tous les 1000 ticks) ne mobilise pas les builders à chaque tick, ils améliorent le contrôleur.
const REPAIR_RATIO = 0.8;

// Répare la structure en cours, ou la plus proche sous `ratio` de ses points de vie (hors murs et remparts).
// La cible est gardée jusqu'à réparation complète. Vrai si le créep a une structure à réparer.
function repair(creep, ratio) {
  let damaged = Game.getObjectById(creep.memory.repairId);
  // Hors des murs sous menace (defense.unsafe) : cible abandonnée.
  if (!damaged || damaged.hits === damaged.hitsMax || defense.unsafe(creep.room, damaged.pos)) {
    const candidates = creep.room.find(FIND_STRUCTURES, {
      filter: (s) => s.hits < s.hitsMax * ratio && !defense.unsafe(creep.room, s.pos)
        && s.structureType !== STRUCTURE_WALL && s.structureType !== STRUCTURE_RAMPART
        && s.structureType !== 'terminalNode',
    });
    damaged = candidates.length ? creep.pos.findClosestByPath(candidates) : null;
    creep.memory.repairId = damaged ? damaged.id : undefined;
  }
  if (!damaged) return false;
  const result = creep.repair(damaged);
  if (result === ERR_NOT_IN_RANGE) move.to(creep, damaged);
  else if (result === OK) sources.stepAway(creep);
  return true;
}

// Gain qu'une barrière reçoit avant que le builder en change (un peu plus d'un plein de 8 CARRY).
// damagedStructure renvoie la pire toutes les 10 ticks : avec des murs au même niveau, le builder changeait de côté
// de la salle en continu et la coupe d'E25S3 ne montait que de ~150 PV/tick (raid de deadlydd du 2026-11-27).
const FORTIFY_STEP = 50000;

// Répare la structure que les tours entretiennent (defense.damagedStructure : murs et remparts de la coupe compris) :
// la défense passe avant l'amélioration. La cible est gardée jusqu'à FORTIFY_STEP PV de plus (ou sa cible).
// Vrai si le créep a de quoi réparer.
function fortify(creep) {
  let damaged = Game.getObjectById(creep.memory.fortifyId);
  if (!damaged || damaged.hits >= creep.memory.fortifyUntil || defense.unsafe(creep.room, damaged.pos)) {
    damaged = defense.damagedStructure(creep.room);
    creep.memory.fortifyId = damaged ? damaged.id : undefined;
    creep.memory.fortifyUntil = damaged ? Math.min(defense.repairTarget(damaged), damaged.hits + FORTIFY_STEP) : undefined;
  }
  if (!damaged) return false;
  const result = creep.repair(damaged);
  if (result === ERR_NOT_IN_RANGE) move.to(creep, damaged, { range: 3 });
  else if (result === OK) sources.stepAway(creep);
  return true;
}

// Construit le chantier prioritaire de la salle. Vrai si le créep a un chantier.
// Utilisé aussi par les harvesters pour leur surplus.
function build(creep) {
  // Recalculé à chaque tick (3 chantiers actifs au plus, sans calcul de chemin) : un chantier
  // plus prioritaire apparu entre-temps remplace la cible en cours. siteId sert à wait.
  // Un créep (y compris le builder lui-même) sur le chantier d'une structure bloquante (mur...) empêche de la construire
  // (ERR_INVALID_TARGET) : chantier ignoré tant que la case est occupée, sinon le builder s'y bloquerait indéfiniment.
  const sites = creep.room.find(FIND_MY_CONSTRUCTION_SITES, {
    filter: (s) => (!OBSTACLE_OBJECT_TYPES.includes(s.structureType) || !s.pos.lookFor(LOOK_CREEPS).length)
      && !defense.unsafe(creep.room, s.pos),
  });
  const site = target(creep.room, sites);
  creep.memory.siteId = site ? site.id : undefined;
  if (!site) return false;
  // Portée 3 : le créep peut construire en s'écartant de la source qu'il bloquerait.
  const result = creep.build(site);
  if (result === ERR_NOT_IN_RANGE) move.to(creep, site, { range: 3 });
  else if (result === OK) sources.stepAway(creep);
  return true;
}

// Remplace la barrière signalée par le planner (room.memory.swapBarrier), une fois tous les chantiers finis :
// détruite seulement à portée de construction, nouveau chantier posé au tick suivant. Vrai si le créep s'en occupe.
function swapBarrier(creep) {
  const swap = creep.room.memory.swapBarrier;
  if (!swap) return false;
  const pos = new RoomPosition(Math.floor(swap.k / 50), swap.k % 50, creep.room.name);
  if (!creep.pos.inRangeTo(pos, 3)) {
    move.to(creep, pos, { range: 3 });
    return true;
  }
  const old = pos.lookFor(LOOK_STRUCTURES)
    .find((s) => s.structureType === STRUCTURE_WALL || s.structureType === STRUCTURE_RAMPART);
  if (old) {
    // Refusé tant qu'un hostile est dans la salle : la barrière reste.
    old.destroy();
  } else {
    // En cas d'échec, le planner repose la barrière à son prochain passage.
    pos.createConstructionSite(swap.type);
    delete creep.room.memory.swapBarrier;
  }
  return true;
}

// Vrai si les haulers livrent les builders de la salle : pas de stockage (sinon le builder y puise lui-même)
// et au moins un hauler vivant (sinon personne ne viendrait), ou un carrier sur place avec de l'énergie
// (entre deux voyages, le builder récolte lui-même).
function fed(room) {
  if (room.storage) return false;
  return Object.values(Game.creeps).some((c) => (c.memory.role === 'hauler' && c.memory.room === room.name)
    || (c.memory.role === 'carrier' && c.room.name === room.name && c.store[RESOURCE_ENERGY] > 0));
}

// Builder vide qui attend un hauler : il ramasse l'énergie au sol adjacente (hors dépôt des upgraders)
// et se poste à portée de sa cible, pour que l'énergie livrée serve sans nouveau trajet.
function wait(creep) {
  if (sources.goBack(creep)) return;
  // Amélioration en pause (chantiers, hostiles) : le dépôt des upgraders sert de réserve aux builders.
  // Le 2026-12-01 sur E57S44 (RCL 2), 466 d'énergie y dormaient pendant que les builders attendaient vides à côté.
  const d = upgraders.paused(creep.room) && sources.depot(creep.room);
  const stash = d && (d.container ? d.container.store[RESOURCE_ENERGY] > 0 && d.container : sources.depotPile(d));
  if (stash) {
    if ((stash.store ? creep.withdraw(stash, RESOURCE_ENERGY) : creep.pickup(stash)) === ERR_NOT_IN_RANGE) move.to(creep, stash);
    return;
  }
  const pile = creep.pos.findInRange(FIND_DROPPED_RESOURCES, 1, {
    filter: (r) => r.resourceType === RESOURCE_ENERGY && !sources.depotReserved(r),
  })[0];
  if (pile) creep.pickup(pile);
  const target = Game.getObjectById(creep.memory.siteId) || Game.getObjectById(creep.memory.repairId);
  if (target && !creep.pos.inRangeTo(target, 3)) move.to(creep, target, { range: 3 });
}

// Répare les structures très abîmées ; sinon construit les chantiers ; sinon remplace la barrière signalée ;
// sinon renforce murs et remparts avec les tours (fortify) ; sinon répare ce qui est sous REPAIR_RATIO ;
// sinon améliore le contrôleur.
// Sans stockage, les haulers apportent l'énergie (hauler.deliveryTarget) : le builder travaille dès qu'il en porte
// et attend sur place sinon, au lieu de marcher jusqu'aux sources. Avec stockage ou sans hauler, il se recharge seul.
module.exports.run = function (creep) {
  const delivered = fed(creep.room);
  if (delivered) {
    creep.memory.working = creep.store[RESOURCE_ENERGY] > 0;
  } else {
    if (creep.memory.working && creep.store[RESOURCE_ENERGY] === 0) creep.memory.working = false;
    if (!creep.memory.working && creep.store.getFreeCapacity() === 0) creep.memory.working = true;
  }
  if (creep.memory.working && sources.goBack(creep)) return;

  if (!creep.memory.working) {
    if (delivered) wait(creep);
    else sources.collect(creep);
    return;
  }

  // Rétrogradation proche (drapeau posé par le spawner) : droit au contrôleur.
  if (!creep.room.memory.downgrade) {
    // Pioneer : construit puis améliore, sans réparer les restes de l'ancien propriétaire (124 routes usées dans E24S3).
    const pioneer = creep.memory.role === 'pioneer';
    if (!pioneer && repair(creep, URGENT_RATIO)) return;
    if (build(creep)) return;
    if (swapBarrier(creep)) return;
    if (!pioneer && fortify(creep)) return;
    if (!pioneer && repair(creep, REPAIR_RATIO)) return;
    // Plus rien à construire ni à réparer : le builder devient upgrader s'il reste une place au dépôt
    // et que ses WORK entrent dans le budget des upgraders (room.memory.upgradeWork, posé par le spawner).
    // Sans ce budget, chaque builder finissait upgrader : 5 corps de 2 300 pour ~8 énergie/tick d'amélioration.
    // Hors budget, il reste builder (le spawner n'en crée pas d'autre) et améliore en attendant le prochain chantier.
    const room = creep.room;
    // Seulement dans sa salle d'origine : un pioneer converti ailleurs resterait compté dans les upgraders
    // de sa salle d'origine (creep.memory.room), qui en créerait moins pour elle.
    if (room.controller && room.controller.my && creep.memory.room === room.name
      && !room.find(FIND_MY_CONSTRUCTION_SITES).length) {
      const placed = Object.values(Game.creeps)
        .filter((c) => c.memory.role === 'upgrader' && c.memory.room === room.name);
      const work = (c) => c.getActiveBodyparts(WORK);
      const placedWork = placed.reduce((sum, c) => sum + work(c), 0);
      const budget = room.memory.upgradeWork;
      if (placed.length < upgraders.spots(room) && (budget === undefined || placedWork + work(creep) <= budget)) {
        creep.memory.role = 'upgrader';
        return;
      }
    }
  }
  if (creep.upgradeController(creep.room.controller) === ERR_NOT_IN_RANGE) {
    move.to(creep, creep.room.controller);
  }
};

module.exports.build = build;
