import * as THREE from "three";
import { PLYLoader } from "three/addons/loaders/PLYLoader.js";

// Owned exclusively by the inspection page, outside any WorldSession.
export function createReferenceScene(ply) {
  const geometry = new PLYLoader().parse(ply);
  const points = geometry.getAttribute("position");
  if (!points?.count || geometry.getAttribute("color")?.count !== points.count) {
    geometry.dispose();
    throw Error("Expected a colored point cloud");
  }
  // Open3D writes double positions which PLYLoader preserves. WebGL needs float attributes.
  if (points.array instanceof Float64Array) {
    geometry.setAttribute("position", new THREE.Float32BufferAttribute(points.array, 3));
  }
  const scene = new THREE.Scene();
  const material = new THREE.PointsMaterial({ vertexColors: true, size: 1, sizeAttenuation: false });
  scene.add(new THREE.Points(geometry, material));
  const depth = new THREE.ShaderMaterial({
    uniforms: { clip: { value: new THREE.Vector2() } },
    vertexShader: `varying float z;
      void main() {
        vec4 eye=modelViewMatrix*vec4(position,1.);
        gl_Position=projectionMatrix*eye;
        gl_PointSize=1.;
        z=-eye.z;
      }`,
    fragmentShader: `varying float z;
      uniform vec2 clip;
      void main() {
        float q=floor(clamp((z-clip.x)/(clip.y-clip.x),0.,1.)*65535.+.5);
        gl_FragColor=vec4(floor(q/256.)/255.,mod(q,256.)/255.,1.,1.);
      }`,
  });
  const renderer = new THREE.WebGLRenderer({ antialias: false });
  const gl = renderer.getContext();
  gl.disable(gl.DITHER);
  const target = new THREE.WebGLRenderTarget(1, 1);
  return {
    pointCount: points.count,
    capture(camera, { width, height }) {
      renderer.setSize(width, height, false);
      renderer.render(scene, camera);
      const image = renderer.domElement.toDataURL("image/png");
      target.setSize(width, height);
      const bytes = new Uint8Array(width * height * 4);
      try {
        depth.uniforms.clip.value.set(camera.near, camera.far);
        scene.overrideMaterial = depth;
        renderer.setRenderTarget(target);
        renderer.render(scene, camera);
        renderer.readRenderTargetPixels(target, 0, 0, width, height, bytes);
      } finally {
        renderer.setRenderTarget(null);
        scene.overrideMaterial = null;
      }
      const packed = new Uint8Array(width * height * 3);
      for (let y = 0; y < height; y++)
        for (let x = 0; x < width; x++) {
          const src = 4 * ((height - 1 - y) * width + x);
          const dst = 3 * (y * width + x);
          packed[dst] = bytes[src];
          packed[dst + 1] = bytes[src + 1];
          packed[dst + 2] = bytes[src + 2];
        }
      return { image, depth: packed };
    },
    dispose() {
      geometry.dispose();
      material.dispose();
      depth.dispose();
      target.dispose();
      renderer.dispose();
    },
  };
}
