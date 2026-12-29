import {
  BoxGeometry, CatmullRomCurve3, CylinderGeometry, DoubleSide, Group, Mesh, MeshStandardMaterial,
  Quaternion, SphereGeometry, TorusGeometry, TubeGeometry, Vector3,
} from 'three'
import { mergeGeometries } from 'three/addons/utils/BufferGeometryUtils.js'

const sides = [-1, 1]
const tau = 2 * Math.PI
const rear = -.435, front = .625
const axle = [0, .31, .038], stem = [0, .735, .447]
const up = new Vector3(0, 1, 0)

// 每个独立转动的部件按材质合批，轮辐和车架的细节不增加逐帧绘制次数。
function group(name, at, shape) {
  const parts = new Map()
  function add(material, geometry, [x, y, z]) {
    if (!parts.has(material)) parts.set(material, [])
    parts.get(material).push(geometry.translate(x, y, z))
  }
  function tube(material, radius, a, b, facets = 12) {
    const first = new Vector3(...a), last = new Vector3(...b)
    const delta = last.clone().sub(first)
    const rod = new CylinderGeometry(radius, radius, delta.length(), facets)
    rod.applyQuaternion(new Quaternion().setFromUnitVectors(up, delta.normalize()))
    add(material, rod, first.lerp(last, .5).toArray())
  }
  function curve(material, radius, path, steps = 20) {
    const route = new CatmullRomCurve3(path.map(p => new Vector3(...p)))
    add(material, new TubeGeometry(route, steps, radius, 10), [0, 0, 0])
  }
  function ring(material, center, radius, width) {
    add(material, new TorusGeometry(radius, width, 10, radius > .2 ? 72 : 40).rotateY(Math.PI / 2), center)
  }
  function oval(material, center, x, y, z) {
    add(material, new SphereGeometry(1, 20, 12).scale(x, y, z), center)
  }
  function box(material, center, x, y, z) {
    add(material, new BoxGeometry(x, y, z), center)
  }
  function saddle(material) {
    const geometry = new SphereGeometry(1, 32, 18)
    const p = geometry.attributes.position
    for (let i = 0; i < p.count; i++) {
      const z = p.getZ(i), nose = Math.max(0, z)
      const width = .095 - .049 * Math.min(1, nose * 2)
      p.setXYZ(i, p.getX(i) * width, p.getY(i) * .023, z * (.105 + nose * .063))
    }
    geometry.computeVertexNormals()
    add(material, geometry, [0, .864, -.116])
  }
  function mudguard(material, z, start, arc) {
    const shell = new TorusGeometry(.311, .034, 14, 42, arc, -1.46, 2.92)
    shell.rotateZ(start).rotateY(-Math.PI / 2)
    add(material, shell, [0, .32, z])
  }
  shape({ tube, curve, ring, oval, box, mudguard, saddle })
  const node = new Group()
  node.name = name
  node.position.set(...at)
  for (const [material, geometries] of parts) {
    node.add(new Mesh(mergeGeometries(geometries), material))
    for (const g of geometries) g.dispose()
  }
  return node
}

function finish(color, metalness = .05, roughness = .51, emissive = 0) {
  return new MeshStandardMaterial({ color, metalness, roughness, emissive })
}

export function makeBike() {
  const enamel = finish(0x12716a, .49, .23)
  enamel.side = DoubleSide
  const brass = finish(0xe8b261, .77, .28)
  const steel = finish(0xb1bbc0, .83, .3)
  const black = finish(0x211e23, .08, .68)
  const leather = finish(0x8e4423, .02, .49)
  const cream = finish(0xf8d8a2)
  const lamp = finish(0xffebbc, .1, .16, 0xffc466)
  const red = finish(0xb52011, .41, .19, 0x510700)
  const mesh = group('City bike', [0, 0, 0], ({ tube, curve, oval, box, ring, mudguard, saddle }) => {
    const seat = [0, .735, -.075]
    tube(enamel, .022, axle, seat)
    tube(brass, .025, seat, [0, .705, -.067])
    tube(steel, .014, seat, [0, .855, -.116])
    oval(black, [0, .843, -.116], .089, .019, .096)
    saddle(leather)
    curve(enamel, .026, [axle, [0, .36, .19], [0, .54, .31], stem])
    curve(enamel, .012, [[0, .493, -.011], [0, .49, .148], [0, .593, .275], [0, .834, .429]])
    tube(brass, .04, [-.048, .31, .038], [.048, .31, .038])
    tube(enamel, .031, stem, [0, .914, .414])
    tube(brass, .034, stem, [0, .757, .443])
    tube(brass, .034, [0, .894, .418], [0, .914, .414])
    curve(steel, .017, [[0, .91, .414], [0, 1.03, .407], [0, 1.075, .49]])
    oval(brass, [0, 1.075, .49], .03, .021, .024)
    // 包边与支撑条贴合挡泥板弧度。
    for (const [z, start, arc] of [[rear, .34, 3.04], [front, .78, 2.29]]) {
      mudguard(enamel, z, start, arc)
      const along = (x, dist, t) => [x, .32 + dist * Math.sin(t), z + dist * Math.cos(t)]
      const pin = z === rear ? 2.98 : 2.83
      for (const s of sides) {
        const edge = Array.from({ length: 15 }, (_, i) => along(s * .034, .315, start + arc * i / 14))
        curve(brass, .0025, edge, 42)
        tube(steel, .003, [s * .047, .32, z], along(s * .033, .318, pin))
        tube(brass, .011, [s * .056, .32, z], [s * .072, .32, z], 6)
      }
    }
    // 车灯、反光片和扶手铃。
    tube(steel, .009, [0, .788, .435], [0, .815, .512])
    oval(enamel, [0, .839, .507], .053, .053, .049)
    tube(brass, .051, [0, .839, .538], [0, .839, .558], 28)
    oval(lamp, [0, .839, .558], .045, .045, .012)
    oval(brass, [0, .431, -.75], .024, .031, .022)
    oval(red, [0, .431, -.764], .02, .026, .016)
    tube(black, .006, [.132, 1.073, .505], [.132, 1.108, .505])
    oval(brass, [.132, 1.11, .505], .027, .018, .027)
    // 后货架带小型绑带，预留裙摆上方间隙。
    for (const z of [-.693, -.57, -.445, -.308]) {
      tube(enamel, .007, [-.075, .708, z], [.075, .708, z])
    }
    // 前后齿比 2:1，链条绕前大盘和后飞轮。
    ring(black, [.074, .31, .038], .097, .004)
    ring(black, [.074, .32, rear], .0485, .004)
    for (const s of sides) {
      const chainStart = new Vector3(.074, .31 + s * .097, .038)
      const chainEnd = new Vector3(.074, .32 + s * .0485, rear)
      tube(black, .004, chainStart.toArray(), chainEnd.toArray())
      for (let n = 1; n < 30; n++) {
        const [, y, z] = chainStart.clone().lerp(chainEnd, n / 30).toArray()
        tube(steel, .003, [.069, y, z], [.079, y, z], 5)
      }
      curve(brass, .0025, [[s * .012, .493, -.011], [s * .012, .49, .148],
        [s * .012, .593, .275], [s * .012, .834, .429]])
      for (let n = 0; n < 4; n++) {
        const a = n * .38
        oval(brass, [s * .093 * Math.cos(a), .866, -.116 - .103 * Math.sin(a)], .004, .004, .004)
      }
      tube(steel, .005, [s * .053, .832, -.155], [0, .789, -.095])
      tube(enamel, .007, [s * .075, .708, -.693], [s * .075, .708, -.308])
      tube(enamel, .005, [s * .075, .708, -.664], [s * .06, .32, rear])
      tube(enamel, .005, [s * .075, .708, -.366], [s * .06, .32, rear])
      tube(steel, .005, [s * .075, .708, -.308], [s * .013, .695, -.067])
      tube(leather, .009, [s * .036, .711, -.692], [s * .036, .711, -.308])
      const dropout = [s * .055, .32, rear]
      tube(enamel, .011, seat, dropout)
      tube(enamel, .014, dropout, axle)
      curve(enamel, .015, [stem, [s * .05, .64, .48], [s * .05, .41, .563], [s * .05, .32, front]])
      curve(steel, .012, [[0, 1.075, .49], [s * .11, 1.075, .49], [s * .19, 1.075, .54], [s * .255, 1.075, .54]])
      tube(leather, .018, [s * .195, 1.075, .54], [s * .312, 1.075, .54])
      for (const x of [.196, .308]) tube(brass, .019, [s * (x - .004), 1.075, .54], [s * (x + .004), 1.075, .54])
      curve(steel, .004, [[s * .18, 1.075, .526], [s * .211, 1.068, .576], [s * .281, 1.057, .572]])
      curve(black, .0026, [[s * .18, 1.075, .526], [s * .128, .988, .667],
        [-s * .07, .905, .5], [-s * .043, .778, .439], [-s * .034, .59, .49]], 36)
      box(black, [s * .028, .59, .49], .018, .042, .044)
    }
  })

  const wheels = [rear, front].map(z => group(z === rear ? 'Rear wheel' : 'Front wheel', [0, .32, z],
    ({ ring, tube }) => {
      const center = [0, 0, 0]
      ring(black, center, .296, .024)
      ring(steel, center, .272, .011)
      for (const s of sides) ring(cream, [s * .020, 0, 0], .284, .0056)
      for (let n = 0; n < 32; n++) {
        const a = n * tau / 32, offset = n % 4 < 2 ? .6 : -.6
        tube(steel, .0013, [n % 2 ? .033 : -.033, .019 * Math.sin(a + offset), .019 * Math.cos(a + offset)],
          [0, .264 * Math.sin(a), .264 * Math.cos(a)], 5)
      }
      tube(steel, .021, [-.055, 0, 0], [.055, 0, 0])
      tube(brass, .009, [-.07, 0, 0], [.07, 0, 0])
      for (const s of sides) tube(steel, .029, [s * .03, 0, 0], [s * .035, 0, 0])
      tube(brass, .006, [0, -.269, 0], [0, -.227, 0], 8)
      tube(cream, .009, [0, 0, .169], [0, 0, .225], 8)
      if (z === rear) {
        tube(steel, .028, [.055, 0, 0], [.074, 0, 0])
        ring(brass, [.074, 0, 0], .038, .009)
      }
    }))
  const crank = group('Crankset', axle, ({ tube, ring }) => {
    tube(steel, .016, [-.095, 0, 0], [.095, 0, 0])
    ring(brass, [.074, 0, 0], .09, .009)
    ring(steel, [.074, 0, 0], .077, .004)
    tube(brass, .021, [.067, 0, 0], [.081, 0, 0])
    for (let i = 0; i < 5; i++) {
      const a = i * tau / 5
      tube(brass, .008, [.074, 0, 0], [.074, .088 * Math.sin(a), .088 * Math.cos(a)])
    }
    for (const s of sides) {
      tube(steel, .013, [s * .09, 0, 0], [s * .09, 0, s * .16])
      tube(steel, .009, [s * .09, 0, s * .16], [s * .145, 0, s * .16])
    }
  })
  const pedals = sides.map(s => group('Pedal ' + s, [s * .145, 0, s * .16], ({ box }) => {
    box(black, [0, 0, 0], .092, .024, .088)
    box(brass, [0, 0, 0], .076, .012, .09)
  }))
  crank.add(...pedals)
  mesh.add(...wheels, crank)
  function turn(angle) {
    for (const wheel of wheels) wheel.rotation.x = angle * 2
    crank.rotation.x = angle
    for (const pedal of pedals) pedal.rotation.x = -angle
  }
  return { mesh, turn }
}
