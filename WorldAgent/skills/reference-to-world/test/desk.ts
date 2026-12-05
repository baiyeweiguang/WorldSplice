import {
  AmbientLight,
  BoxGeometry,
  CircleGeometry,
  Color,
  DirectionalLight,
  Group,
  Mesh,
  MeshStandardMaterial,
  Vector3,
} from "three";
import type { WorldClient } from "@worldsplice/client";

// TUM office fixture in the gravity-aligned DA3 coordinate system.
const showDie = true;
const offset = [0, 0, 0];

export default {
  mount(api) {
    const material = (color: number) => new MeshStandardMaterial({ color });
    api.scene.background = new Color(0x39434a);
    const light = new DirectionalLight(0xffffff, 2.1);
    light.position.set(-1, 3, 2);
    api.scene.add(light, new AmbientLight(0xfff9ed, 1.8));
    const desk = new Group();
    desk.rotation.y = 0.49;
    desk.position.set(0.212, 0, -0.345);
    const top = new Mesh(new BoxGeometry(1.46, 0.021, 0.43), material(0xe2d4b9));
    top.position.set(0.73, 0.445, -0.215);
    desk.add(top);
    for (const x of [0.055, 1.405])
      for (const z of [-0.05, -0.38]) {
        const leg = new Mesh(new BoxGeometry(0.034, 0.435, 0.034), material(0x36343a));
        leg.position.set(x, 0.2175, z);
        desk.add(leg);
      }
    api.scene.add(desk);
    api.registerEntity({
      id: "office-desk",
      semanticClass: "desk",
      root: desk,
      bbox: { center: [0.73, 0.228, -0.215], halfSize: [0.73, 0.228, 0.215] },
    });
    if (showDie) {
      const half = 0.051,
        radius = 0.02,
        inner = half - radius;
      const box = new BoxGeometry(half * 2, half * 2, half * 2, 10, 10, 10);
      const pos = box.getAttribute("position"),
        norm = box.getAttribute("normal");
      for (let i = 0; i < pos.count; i++) {
        const point = new Vector3().fromBufferAttribute(pos, i);
        const center = point.clone().clampScalar(-inner, inner);
        const n = point.sub(center).normalize();
        center.addScaledVector(n, radius);
        pos.setXYZ(i, center.x, center.y, center.z);
        norm.setXYZ(i, n.x, n.y, n.z);
      }
      const die = new Mesh(box, material(0xffc624));
      die.position.set(0.444 + offset[0], 0.5065 + offset[1], -0.525 + offset[2]);
      die.rotation.y = 0.49;
      const dot = new CircleGeometry(0.0065, 16),
        ink = material(0x28212b);
      const faces = [
        [0, 1, 0, 5],
        [0, -1, 0, 2],
        [0, 0, 1, 4],
        [0, 0, -1, 3],
        [-1, 0, 0, 6],
        [1, 0, 0, 1],
      ];
      for (const [x, y, z, count] of faces) {
        const side = new Group();
        side.quaternion.setFromUnitVectors(new Vector3(0, 0, 1), new Vector3(x, y, z));
        const xy = [];
        if (count % 2) xy.push([0, 0]);
        if (count >= 2) xy.push([-1, -1], [1, 1]);
        if (count >= 4) xy.push([1, -1], [-1, 1]);
        if (count === 6) xy.push([-1, 0], [1, 0]);
        for (const [u, v] of xy) {
          const pip = new Mesh(dot, ink);
          pip.position.set(u * 0.022, v * 0.022, half + 0.0001);
          side.add(pip);
        }
        die.add(side);
      }
      api.scene.add(die);
      api.registerEntity({
        id: "yellow-die",
        semanticClass: "die",
        root: die,
        bbox: { center: [0, 0, 0], halfSize: [half, half, half] },
      });
    }
    api.camera.position.set(0.3, 1.2, 0.3);
    api.camera.lookAt(0.44, 0.5, -0.53);
    return {
      syncScene() {},
      step() {},
      observe() {
        return { game: {} };
      },
    };
  },
} satisfies WorldClient;
