const move = require('../move');
const defense = require('../defense');

// Portée de RANGED_ATTACK.
const RANGE = 3;

// Poste de tir libre (ou déjà tenu par ce créep) sur `enemy` (defense.firingSpots), ou undefined.
// Rempart d'abord (il encaisse à la place du défenseur), puis la case la moins exposée aux RANGED_ATTACK hostiles,
// puis la plus proche du défenseur.
function bestSpot(creep, enemy, hostiles) {
  const score = (pos) => {
    const covered = pos.lookFor(LOOK_STRUCTURES).some((s) => s.structureType === STRUCTURE_RAMPART);
    const exposure = covered ? 0 : hostiles.reduce((sum, h) => sum
      + (h.pos.inRangeTo(pos, RANGE) ? h.getActiveBodyparts(RANGED_ATTACK) : 0), 0);
    return (covered ? 0 : 1e6) + exposure * 1e3 + creep.pos.getRangeTo(pos);
  };
  let best;
  let bestScore = Infinity;
  for (const pos of defense.firingSpots(creep.room, enemy)) {
    if (!pos.isEqualTo(creep.pos) && pos.lookFor(LOOK_CREEPS).length) continue;
    const s = score(pos);
    if (s < bestScore) {
      best = pos;
      bestScore = s;
    }
  }
  return best;
}

// Défenseur à distance : tire depuis un poste à portée de l'ennemi, rempart ou case derrière la coupe (le tir passe
// par-dessus les murs). Ennemi entré dans les murs (defense.inBase) sans poste libre : il s'en approche à portée 3, sous
// le feu des tours. Ennemi dehors sans poste libre : il ne sort jamais, il attend.
// Vise la cible des tours si elle est à portée (tir concentré), sinon l'hostile à portée le plus proche.
// Reste près du spawn sans hostile.
module.exports.run = function (creep) {
  const hostiles = defense.threats(creep.room);
  const enemy = creep.pos.findClosestByRange(hostiles);
  if (!enemy) {
    const post = creep.pos.findClosestByRange(FIND_MY_SPAWNS) || creep.room.controller;
    if (post && !creep.pos.inRangeTo(post, 3)) move.to(creep, post);
    return;
  }
  // Poste sur la cible des tours d'abord, sinon sur le plus proche des hostiles qui en offre un.
  const focus = defense.target(creep.room);
  const order = [...hostiles].sort((a, b) => creep.pos.getRangeTo(a) - creep.pos.getRangeTo(b));
  let spot;
  for (const h of focus ? [focus, ...order] : order) {
    spot = bestSpot(creep, h, hostiles);
    if (spot) break;
  }
  if (spot) {
    if (!creep.pos.isEqualTo(spot)) move.to(creep, spot);
  } else if (defense.inBase(creep.room, enemy.pos) && !creep.pos.inRangeTo(enemy, RANGE)) {
    move.to(creep, enemy, { range: RANGE });
  }
  const shot = focus && creep.pos.inRangeTo(focus, RANGE) ? focus : order.find((h) => creep.pos.inRangeTo(h, RANGE));
  if (shot) creep.rangedAttack(shot);
};
