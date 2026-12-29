import assert from 'node:assert/strict';
import { test } from 'node:test';

async function runner() {
  const { movement } = await import(new URL('../character-ride.js', import.meta.url).href);
  const { Bone, Group, Skeleton, Vector3 } = await import('three' as string);
  const rig = new Group();
  const joints = ['Root', 'Head', ...[-1, 1].flatMap(side =>
    ['Thigh', 'Shin', 'Foot', 'Upper', 'Fore', 'Hand'].map(name => name + side))];
  for (const name of joints) {
    const bone = new Bone();
    bone.name = name;
    rig.add(bone);
  }
  rig.skeleton = new Skeleton(rig.children);
  const move = movement(rig);
  return (cycle: number) => {
    move(false, cycle * Math.PI * 2, 1);
    return (name: string, x = 0, y = 0, z = 0) =>
      rig.getObjectByName(name).localToWorld(new Vector3(x, y, z));
  };
}

test('跑步两脚轮换承重，脚掌支撑时不滑，蹬地后双脚离地', async () => {
  const at = await runner();
  for (const s of [-1, 1]) {
    const start = s < 0 ? .5 : 0;
    const marks = [];
    for (let i = 0; i <= 30; i++) {
      const pose = at(start + i / 100);
      const toe = pose('Foot' + s, 0, -.076, .152);
      const heel = pose('Foot' + s, 0, -.076, -.052);
      const height = Math.min(heel.y, toe.y);
      assert.ok(Math.abs(height) < .008, `第 ${i}% 步相鞋底离地 ${height} m`);
      if (i >= 8) marks.push(toe.z + 1.75 * i / 100);
    }
    const slip = Math.max(...marks) - Math.min(...marks);
    assert.ok(slip < .008, `支撑期鞋尖滑移 ${slip} m`);
    const flight = at(start + .41);
    for (const leg of [-1, 1]) {
      assert.ok(flight('Foot' + leg, 0, -.076, .152).y > .02);
      assert.ok(flight('Foot' + leg, 0, -.076, -.052).y > .02);
    }
  }
});

test('跑步时手掌顺着前臂摆动，手腕不反折', async () => {
  const at = await runner();
  for (let i = 0; i < 80; i++) {
    const pose = at(i / 80);
    for (const s of [-1, 1]) {
      const elbow = pose('Fore' + s);
      const wrist = pose('Hand' + s);
      const palm = pose('Hand' + s, .087 * s);
      const bend = palm.sub(wrist).angleTo(wrist.sub(elbow)) * 180 / Math.PI;
      assert.ok(bend < 20, `前臂与手掌夹角 ${bend}°`);
    }
  }
});

test('跑步换腿时异侧手臂前摆，支撑结束后后脚跟回收', async () => {
  const at = await runner();
  for (const side of [1, -1]) {
    const start = side === 1 ? 0 : .5;
    for (const t of [0, .24, .33, .41]) {
      const pose = at(start + t);
      const knees = pose('Shin1').z - pose('Shin-1').z;
      const hands = pose('Hand1').z - pose('Hand-1').z;
      assert.ok(knees * hands < 0, `膝盖和手腕同向摆动，步相 ${start + t}`);
    }
    const push = at(start + .33)('Foot' + side);
    const recover = at(start + .5)('Foot' + side);
    assert.ok(recover.y > push.y + .15 && recover.z < push.z, '离地后脚跟应先向后上方收起');
  }
});
