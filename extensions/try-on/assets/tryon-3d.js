/*
 * Ouros Jewels "Try On Me": 3D ring renderer.
 * Loaded on demand by tryon.js for rings that have a 3D model (GLB made from the ring's CAD file).
 * The ring is drawn in 3D on the tracked finger. An invisible finger-shaped cylinder hides the part
 * of the ring that is behind the finger, so the ring really looks worn. The metal colour follows the
 * selected tone, and the metal and stones reflect a studio light environment.
 */

var TONE_METAL = {
  white: [0.95, 0.95, 0.96],
  yellow: [1.0, 0.77, 0.4],
  rose: [0.96, 0.66, 0.55],
};

var STONE_NAME = /diamond|stone|gem|crystal|brill|cz|moiss|emerald|ruby|sapphire|pearl/i;

/**
 * Turn the model so that the finger runs along +Y, the top of the ring (the stone) faces +Z,
 * and the inside of the band has radius 1. Works whatever axes the CAD export used.
 */
function normalizeRing(THREE, root) {
  root.updateMatrixWorld(true);
  var pts = [];
  var v = new THREE.Vector3();
  root.traverse(function (o) {
    if (!o.isMesh || !o.geometry || !o.geometry.attributes.position) return;
    var pos = o.geometry.attributes.position;
    var step = Math.max(1, Math.floor(pos.count / 20000));
    for (var i = 0; i < pos.count; i += step) {
      v.fromBufferAttribute(pos, i).applyMatrix4(o.matrixWorld);
      pts.push(v.x, v.y, v.z);
    }
  });
  if (!pts.length) throw new Error("The 3D file has no shapes in it.");
  var min = [Infinity, Infinity, Infinity];
  var max = [-Infinity, -Infinity, -Infinity];
  for (var p = 0; p < pts.length; p += 3) {
    for (var k = 0; k < 3; k++) {
      if (pts[p + k] < min[k]) min[k] = pts[p + k];
      if (pts[p + k] > max[k]) max[k] = pts[p + k];
    }
  }
  var ext = [max[0] - min[0], max[1] - min[1], max[2] - min[2]];
  // The finger goes through the thinnest direction of a ring.
  var axis = ext.indexOf(Math.min(ext[0], ext[1], ext[2]));
  var others = [0, 1, 2].filter(function (k) {
    return k !== axis;
  });
  // The stone side makes one direction taller than the band is wide.
  var up = ext[others[0]] >= ext[others[1]] ? others[0] : others[1];
  var side = up === others[0] ? others[1] : others[0];
  var radius = ext[side] / 2;
  var sideCenter = (min[side] + max[side]) / 2;

  // Try the band centre at both ends of the tall direction; the right one leaves an empty hole.
  function innerRadius(centerUp) {
    var best = Infinity;
    for (var q = 0; q < pts.length; q += 3) {
      var ds = pts[q + side] - sideCenter;
      var du = pts[q + up] - centerUp;
      var r = Math.sqrt(ds * ds + du * du);
      if (r < best) best = r;
    }
    return best;
  }
  var cLow = min[up] + radius; // stone at the top (+up)
  var cHigh = max[up] - radius; // stone at the bottom (-up)
  var rLow = innerRadius(cLow);
  var rHigh = innerRadius(cHigh);
  var stoneAtPlus = rLow >= rHigh;
  var centerUp = stoneAtPlus ? cLow : cHigh;
  var rInner = Math.max(stoneAtPlus ? rLow : rHigh, radius * 0.5);

  var center = [0, 0, 0];
  center[axis] = (min[axis] + max[axis]) / 2;
  center[side] = sideCenter;
  center[up] = centerUp;

  // Basis: model axes -> X = side, Y = axis (finger), Z = up (stone, towards the camera).
  var basis = new THREE.Matrix4();
  var e = function (k, sign) {
    var a = [0, 0, 0];
    a[k] = sign;
    return new THREE.Vector3(a[0], a[1], a[2]);
  };
  var X = e(side, 1);
  var Y = e(axis, 1);
  var Z = e(up, stoneAtPlus ? 1 : -1);
  // Keep it right-handed.
  if (new THREE.Vector3().crossVectors(X, Y).dot(Z) < 0) X.negate();
  basis.makeBasis(X, Y, Z).transpose(); // rows = new axes, so this maps model -> ring space

  var m = new THREE.Matrix4()
    .makeScale(1 / rInner, 1 / rInner, 1 / rInner)
    .multiply(basis)
    .multiply(new THREE.Matrix4().makeTranslation(-center[0], -center[1], -center[2]));
  var holder = new THREE.Group();
  holder.add(root);
  root.applyMatrix4(m);
  return { object: holder, outerRadius: radius / rInner, bandWidth: ext[axis] / rInner };
}

/**
 * A jewellery-studio light setting for reflections: a dark room with several bright soft boxes.
 * The strong light/dark contrast is what makes polished metal look shiny and facets flash.
 */
function studioEnvironment(THREE) {
  var env = new THREE.Scene();
  var room = new THREE.Mesh(
    new THREE.BoxGeometry(20, 20, 20),
    new THREE.MeshBasicMaterial({ color: 0x707074, side: THREE.BackSide }),
  );
  env.add(room);
  var panel = function (w, h, x, y, z, strength) {
    var m = new THREE.MeshBasicMaterial({ color: 0xffffff, side: THREE.DoubleSide });
    m.color.setScalar(strength);
    var p = new THREE.Mesh(new THREE.PlaneGeometry(w, h), m);
    p.position.set(x, y, z);
    p.lookAt(0, 0, 0);
    env.add(p);
  };
  panel(8, 4, 0, 9, 3, 6); // big top light
  panel(3, 8, -9, 2, 2, 4); // left strip
  panel(3, 8, 9, 2, 2, 4); // right strip
  // Striped lights behind the viewer: each facet catches a light or a gap, so stones flash.
  for (var i = -3; i <= 3; i++) panel(1.3, 9, i * 2.3, 1, 9.5, i % 2 ? 6 : 3.5);
  panel(10, 3, 0, -7, 6, 2); // floor bounce
  panel(1.5, 1.5, 5, 6, 6, 10); // small hot spots for sparkle
  panel(1.5, 1.5, -5, 5, 7, 10);
  panel(1.2, 1.2, 3, -4, 8, 8);
  panel(1.2, 1.2, -4, 7, -5, 8);
  return env;
}

/** For the stones: a dark room full of small bright lights, so every facet is either dark or flashing. */
function sparkleEnvironment(THREE) {
  var env = new THREE.Scene();
  env.add(
    new THREE.Mesh(
      new THREE.BoxGeometry(20, 20, 20),
      new THREE.MeshBasicMaterial({ color: 0x1a1a1e, side: THREE.BackSide }),
    ),
  );
  var seed = 7;
  var rnd = function () {
    seed = (seed * 16807) % 2147483647;
    return seed / 2147483647;
  };
  for (var i = 0; i < 46; i++) {
    var m = new THREE.MeshBasicMaterial({ color: 0xffffff, side: THREE.DoubleSide });
    m.color.setScalar(3 + rnd() * 9);
    var size = 0.8 + rnd() * 2.2;
    var p = new THREE.Mesh(new THREE.PlaneGeometry(size, size * (0.5 + rnd())), m);
    var th = rnd() * Math.PI * 2;
    var z = rnd() * 1.6 - 0.5; // more lights on the viewer's side and above
    var rr = Math.sqrt(Math.max(0, 1 - z * z));
    p.position.set(Math.cos(th) * rr * 9, Math.sin(th) * rr * 9 + 2, z * 9);
    p.lookAt(0, 0, 0);
    env.add(p);
  }
  return env;
}

function diamondMaterial(THREE, envCube) {
  return new THREE.ShaderMaterial({
    uniforms: {
      envMap: { value: envCube },
      exposure: { value: 1 },
      viewDir: { value: new THREE.Vector3(0, 0, -1) },
    },
    vertexShader: [
      "varying vec3 vWorld;",
      "void main() {",
      "  vec4 w = modelMatrix * vec4(position, 1.0);",
      "  vWorld = w.xyz;",
      "  gl_Position = projectionMatrix * viewMatrix * w;",
      "}",
    ].join("\n"),
    fragmentShader: [
      "uniform samplerCube envMap;",
      "uniform float exposure;",
      "uniform vec3 viewDir;",
      "varying vec3 vWorld;",
      "float hash(vec3 p) { return fract(sin(dot(p, vec3(12.9898, 78.233, 37.719))) * 43758.5453); }",
      "vec3 envAt(vec3 d) { return textureCube(envMap, d).rgb; }",
      "void main() {",
      // facet normal from screen derivatives: every facet is perfectly flat, like a cut stone
      "  vec3 n = normalize(cross(dFdx(vWorld), dFdy(vWorld)));",
      "  vec3 v = normalize(viewDir);",
      "  if (dot(n, v) > 0.0) n = -n;",
      "  float cosT = clamp(dot(-v, n), 0.0, 1.0);",
      "  float fres = 0.17 + 0.83 * pow(1.0 - cosT, 5.0);",
      "  vec3 refl = envAt(reflect(v, n));",
      // a fixed per-facet tilt stands in for the many inner pavilion facets
      "  vec3 h = vec3(hash(floor(n * 23.0)), hash(floor(n * 23.0) + 7.1), hash(floor(n * 23.0) + 3.7)) - 0.5;",
      "  vec3 back = normalize(-n + h * 1.4);",
      "  vec3 col;",
      "  vec3 iors = vec3(2.40, 2.42, 2.45);",
      "  for (int i = 0; i < 3; i++) {",
      "    vec3 r = refract(v, n, 1.0 / iors[i]);",
      "    r = reflect(r, back);",
      "    vec3 outDir = refract(r, -n, iors[i]);",
      "    if (dot(outDir, outDir) < 0.01) outDir = reflect(r, -n);",
      "    col[i] = envAt(outDir)[i];",
      "  }",
      "  vec3 c = mix(col, refl, fres);",
      // lift the darks a little: a real stone is never fully black, it picks up the skin and metal
      "  c = c * 0.8 + vec3(0.26);",
      "  c *= exposure;",
      "  gl_FragColor = vec4(c, 1.0);",
      "  #include <tonemapping_fragment>",
      "  #include <colorspace_fragment>",
      "}",
    ].join("\n"),
  });
}

export async function createRing3D(opts) {
  var mods = await Promise.all([import(opts.three), import(opts.gltfLoader)]);
  var THREE = mods[0];
  var GLTFLoader = mods[1].GLTFLoader;

  var canvas = document.createElement("canvas");
  var renderer = new THREE.WebGLRenderer({ canvas: canvas, alpha: true, antialias: true, preserveDrawingBuffer: true });
  renderer.setPixelRatio(1);
  renderer.outputColorSpace = THREE.SRGBColorSpace;
  renderer.toneMapping = THREE.ACESFilmicToneMapping;
  renderer.toneMappingExposure = 1.15;
  renderer.setClearColor(0x000000, 0);

  var scene = new THREE.Scene();
  var pmrem = new THREE.PMREMGenerator(renderer);
  scene.environment = pmrem.fromScene(studioEnvironment(THREE), 0.02).texture;
  var key = new THREE.DirectionalLight(0xffffff, 1.6);
  key.position.set(0.3, 1, 1.2);
  scene.add(key);

  var camera = new THREE.OrthographicCamera(0, 1, 0, -1, -5000, 5000);

  var gltf = await new GLTFLoader().loadAsync(opts.modelUrl);
  var ring = normalizeRing(THREE, gltf.scene);

  var metalMat = new THREE.MeshPhysicalMaterial({ metalness: 1, roughness: 0.09, envMapIntensity: 1.4 });
  // Stones: a diamond shader. Light enters each facet, bends (index 2.42), bounces inside and leaves
  // through another facet, so facets go bright or dark and red/green/blue split slightly ("fire").
  var envScene = sparkleEnvironment(THREE);
  var cubeTarget = new THREE.WebGLCubeRenderTarget(256, { type: THREE.HalfFloatType });
  new THREE.CubeCamera(0.1, 100, cubeTarget).update(renderer, envScene);
  var stoneMat = diamondMaterial(THREE, cubeTarget.texture);
  ring.object.traverse(function (o) {
    if (!o.isMesh) return;
    var name = (o.name || "") + " " + ((o.material && o.material.name) || "");
    var isStone = STONE_NAME.test(name) || (o.material && o.material.transmission > 0);
    o.material = isStone ? stoneMat : metalMat;
  });

  // Invisible finger: writes depth only, so the back of the ring disappears behind it.
  // Inside the ring the finger fits the band; on both sides of the ring the flesh is as thick as
  // the band itself, which hides the back of the band when the hand is seen at an angle.
  var hideMat = new THREE.MeshBasicMaterial({ colorWrite: false, side: THREE.DoubleSide });
  var outer = Math.min(ring.outerRadius * 1.08, 1.4);
  var half = Math.max(ring.bandWidth / 2, 0.05);
  var finger = new THREE.Group();
  var inside = new THREE.Mesh(new THREE.CylinderGeometry(0.97, 0.97, half * 2 + 0.02, 40, 1, false), hideMat);
  // Only the far half (away from the camera), so the stone and its setting are never cut.
  var backHalf = function () {
    return new THREE.CylinderGeometry(outer, outer, 8, 40, 1, false, Math.PI / 2 - 0.3, Math.PI + 0.6);
  };
  var tipSide = new THREE.Mesh(backHalf(), hideMat);
  tipSide.position.y = half + 4;
  var handSide = new THREE.Mesh(backHalf(), hideMat);
  handSide.position.y = -half - 4;
  // The finger itself continues on both sides of the ring at about the inside size of the band.
  var tipCore = new THREE.Mesh(new THREE.CylinderGeometry(0.99, 0.99, 8, 40, 1, false), hideMat);
  tipCore.position.y = half + 4;
  var handCore = new THREE.Mesh(new THREE.CylinderGeometry(0.99, 0.99, 8, 40, 1, false), hideMat);
  handCore.position.y = -half - 4;
  [inside, tipSide, handSide, tipCore, handCore].forEach(function (m) {
    m.renderOrder = -1;
    finger.add(m);
  });

  var pivot = new THREE.Group();
  pivot.add(finger);
  pivot.add(ring.object);
  scene.add(pivot);

  var basis = new THREE.Matrix4();
  var X = new THREE.Vector3();
  var Y = new THREE.Vector3();
  var Z = new THREE.Vector3();

  return {
    canvas: canvas,
    setTone: function (tone) {
      var c = TONE_METAL[tone] || TONE_METAL.yellow;
      metalMat.color.setRGB(c[0], c[1], c[2], THREE.SRGBColorSpace);
    },
    /**
     * Render the ring for one frame.
     * pose: { center: {x,y}, dir: {x,y,z} along the finger, normal: {x,y,z} out of the back of the hand,
     *         radius: finger radius in pixels }  (image pixels, y down, z towards the camera = smaller)
     */
    /** Follow the brightness of the camera picture (1 = normal), so the ring isn't lit like a studio in a dim room. */
    setExposure: function (k) {
      renderer.toneMappingExposure = 1.15 * k;
    },
    render: function (w, h, pose) {
      if (canvas.width !== w || canvas.height !== h) renderer.setSize(w, h, false);
      camera.left = 0;
      camera.right = w;
      camera.top = 0;
      camera.bottom = -h;
      camera.updateProjectionMatrix();
      if (!pose) {
        pivot.visible = false;
      } else {
        pivot.visible = true;
        // Image coordinates -> scene: y up, z towards the camera.
        Y.set(pose.dir.x, -pose.dir.y, -pose.dir.z).normalize();
        Z.set(pose.normal.x, -pose.normal.y, -pose.normal.z);
        Z.addScaledVector(Y, -Z.dot(Y));
        if (Z.lengthSq() < 1e-6) Z.set(0, 0, 1).addScaledVector(Y, -Y.z);
        Z.normalize();
        X.crossVectors(Y, Z).normalize();
        basis.makeBasis(X, Y, Z);
        pivot.quaternion.setFromRotationMatrix(basis);
        pivot.position.set(pose.center.x, -pose.center.y, 0);
        pivot.scale.setScalar(pose.radius);
      }
      renderer.render(scene, camera);
      return canvas;
    },
  };
}
