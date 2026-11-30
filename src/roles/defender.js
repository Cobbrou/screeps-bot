const move = require('../move');
const defense = require('../defense');

// Portée de RANGED_ATTACK.
const RANGE = 3;

// Poste de tir libre (ou déjà tenu par ce créep) sur `enemy` (defense.firingSpots), ou undefined.
// Rempart d'abord (il encaisse à la place du défenseur), puis la case la moins exposée aux RANGED_ATTACK hostiles,
// puis la plus proche du défenseur. Ennemi pas encore collé à la coupe : postes à l'abri seulement (defense.safeSpots).
function bestSpot(creep, enemy, hostiles) {
  const score = (pos) => {
    const covered = pos.lookFor(LOOK_STRUCTURES).some((s) => s.structureType === STRUCTURE_RAMPART);
    const exposure = covered ? 0 : hostiles.reduce((sum, h) => sum
      + (h.pos.inRangeTo(pos, RANGE) ? h.getActiveBodyparts(RANGED_ATTACK) : 0), 0);
    return (covered ? 0 : 1e6) + exposure * 1e3 + creep.pos.getRangeTo(pos);
  };
  let best;
  let bestScore = Infinity;
  const spots = defense.atWall(creep.room, enemy.pos) ? defense.firingSpots(creep.room, enemy)
    : defense.safeSpots(creep.room, enemy, hostiles);
  for (const pos of spots) {
    if (!pos.isEqualTo(creep.pos) && pos.lookFor(LOOK_CREEPS).length) continue;
    const s = score(pos);
    if (s < bestScore) {
      best = pos;
      bestScore = s;
    }
  }
  return best;
}

// Défenseur à distance : attend qu'un hostile soit collé à la coupe ou dans les murs (defense.atWall), au plus près
// des tours et sans recul possible, ou à portée d'un poste hors de portée des tireurs hostiles (defense.safeSpots :
// pression sans risque, 2026-11-30), puis tire sur lui depuis un poste à portée, rempart ou case derrière la coupe (le tir
// passe par-dessus les murs). Avant, il attend derrière la coupe hors de portée de leur tir (defense.post), sans tirer.
// Ennemi entré dans les murs (defense.inBase) sans poste libre : il s'en approche à portée 3, sous le feu des tours.
// Ennemi dehors sans poste libre : il ne sort jamais, il attend.
// Vise la cible des tours si elle est à portée (tir concentré), sinon l'hostile à portée le plus proche.
// Reste près du spawn sans hostile.
module.exports.run = function (creep) {
  const hostiles = defense.threats(creep.room);
  const ready = hostiles.filter((h) => defense.atWall(creep.room, h.pos) || defense.safeSpots(creep.room, h, hostiles).length);
  const enemy = creep.pos.findClosestByRange(ready);
  if (!enemy) {
    const front = defense.post(creep.room, hostiles);
    const post = front || creep.pos.findClosestByRange(FIND_MY_SPAWNS) || creep.room.controller;
    const range = front ? 1 : 3;
    if (post && !creep.pos.inRangeTo(post, range)) move.to(creep, post, { range });
    return;
  }
  // Poste sur la cible des tours d'abord (si elle est collée à la coupe), sinon sur le plus proche des hostiles
  // collés à la coupe qui en offre un.
  const target = defense.target(creep.room);
  const focus = target && ready.some((h) => h.id === target.id) ? target : null;
  const order = [...ready].sort((a, b) => creep.pos.getRangeTo(a) - creep.pos.getRangeTo(b));
  let spot;
  for (const h of focus ? [focus, ...order] : order) {
    spot = bestSpot(creep, h, hostiles);
    if (spot) break;
  }
  if (spot) {
    if (!creep.pos.isEqualTo(spot)) move.to(creep, spot);
  } else if (defense.inBase(creep.room, enemy.pos)) {
    if (!creep.pos.inRangeTo(enemy, RANGE)) move.to(creep, enemy, { range: RANGE });
  } else {
    // Ennemi dehors, hors de portée de tout poste : attente sur le rempart le plus proche de lui, ou à côté s'il est
    // pris, prêt à tirer dès qu'il vient casser la coupe (2026-11-29 : resté au spawn, à 10 cases de la coupe ouest).
    const rampart = enemy.pos.findClosestByRange(FIND_MY_STRUCTURES, {
      filter: (s) => s.structureType === STRUCTURE_RAMPART && !defense.blocked(creep.room, s.pos),
    });
    const taken = rampart && !rampart.pos.isEqualTo(creep.pos) && rampart.pos.lookFor(LOOK_CREEPS).length > 0;
    if (rampart && !creep.pos.inRangeTo(rampart, taken ? 1 : 0)) move.to(creep, rampart, { range: taken ? 1 : 0 });
  }
  const shot = focus && creep.pos.inRangeTo(focus, RANGE) ? focus : order.find((h) => creep.pos.inRangeTo(h, RANGE));
  if (shot) creep.rangedAttack(shot);
};
