const move = require('../move');
const defense = require('../defense');

// Portée de RANGED_ATTACK.
const RANGE = 3;

// Rempart libre (ou occupé par ce créep) à portée de `enemy`, le plus proche ; sinon le rempart le plus proche
// de `enemy`, même occupé ; ou null.
function rampartNear(creep, enemy) {
  const ramparts = creep.room.find(FIND_MY_STRUCTURES, {
    filter: (s) => s.structureType === STRUCTURE_RAMPART && defense.standable(s),
  });
  const free = ramparts.filter((s) => s.pos.inRangeTo(enemy, RANGE)
    && (s.pos.isEqualTo(creep.pos) || !s.pos.lookFor(LOOK_CREEPS).length));
  return enemy.pos.findClosestByRange(free) || enemy.pos.findClosestByRange(ramparts);
}

// Défenseur à distance : se poste sur un rempart libre à portée de l'ennemi et tire depuis là.
// Aucun libre : s'il est entré dans les murs (defense.inBase), le défenseur s'en approche à portée 3, sous le feu
// des tours ; s'il est dehors, il ne sort jamais : il attend sur le rempart le plus proche de l'ennemi, ou à côté
// s'il est pris, prêt à le relever. Le rempart libre le plus proche pouvait être à 20 cases (nord d'E25S3, 2026-11-28).
// Vise la cible des tours si elle est à portée (tir concentré), sinon l'hostile le plus proche. Reste près du spawn sinon.
module.exports.run = function (creep) {
  const hostiles = defense.threats(creep.room);
  const enemy = creep.pos.findClosestByRange(hostiles);
  if (!enemy) {
    const post = creep.pos.findClosestByRange(FIND_MY_SPAWNS) || creep.room.controller;
    if (post && !creep.pos.inRangeTo(post, 3)) move.to(creep, post);
    return;
  }
  const rampart = rampartNear(creep, enemy);
  const taken = rampart && !rampart.pos.isEqualTo(creep.pos) && rampart.pos.lookFor(LOOK_CREEPS).length > 0;
  if (rampart && !taken && rampart.pos.inRangeTo(enemy, RANGE)) {
    if (!creep.pos.isEqualTo(rampart.pos)) move.to(creep, rampart);
  } else if (defense.inBase(creep.room, enemy.pos)) {
    if (!creep.pos.inRangeTo(enemy, RANGE)) move.to(creep, enemy, { range: RANGE });
  } else if (rampart && !creep.pos.inRangeTo(rampart, taken ? 1 : 0)) {
    move.to(creep, rampart, { range: taken ? 1 : 0 });
  }
  const focus = defense.target(creep.room);
  const shot = focus && creep.pos.inRangeTo(focus, RANGE) ? focus
    : creep.pos.inRangeTo(enemy, RANGE) && enemy;
  if (shot) creep.rangedAttack(shot);
};
