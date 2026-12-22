/*
 * Ouros Jewels "Try On Me": 3D ring renderer.
 * Loaded on demand by tryon.js for rings that have a 3D model (GLB made from the ring's CAD file).
 * The ring is drawn in 3D on the tracked finger. An invisible finger-shaped cylinder hides the part
 * of the ring that is behind the finger, so the ring really looks worn. The metal colour follows the
 * selected tone, and the metal and stones reflect a studio light environment.
 */

var TONE_METAL = {
  white: [0.86, 0.87, 0.88],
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

export async function createRing3D(opts) {
  var mods = await Promise.all([import(opts.three), import(opts.gltfLoader), import(opts.roomEnvironment)]);
  var THREE = mods[0];
  var GLTFLoader = mods[1].GLTFLoader;
  var RoomEnvironment = mods[2].RoomEnvironment;

  var canvas = document.createElement("canvas");
  var renderer = new THREE.WebGLRenderer({ canvas: canvas, alpha: true, antialias: true, preserveDrawingBuffer: true });
  renderer.setPixelRatio(1);
  renderer.outputColorSpace = THREE.SRGBColorSpace;
  renderer.toneMapping = THREE.ACESFilmicToneMapping;
  renderer.toneMappingExposure = 1.05;
  renderer.setClearColor(0x000000, 0);

  var scene = new THREE.Scene();
  var pmrem = new THREE.PMREMGenerator(renderer);
  scene.environment = pmrem.fromScene(new RoomEnvironment(), 0.03).texture;
  var key = new THREE.DirectionalLight(0xffffff, 1.6);
  key.position.set(0.3, 1, 1.2);
  scene.add(key);

  var camera = new THREE.OrthographicCamera(0, 1, 0, -1, -5000, 5000);

  var gltf = await new GLTFLoader().loadAsync(opts.modelUrl);
  var ring = normalizeRing(THREE, gltf.scene);

  var metalMat = new THREE.MeshPhysicalMaterial({ metalness: 1, roughness: 0.16, envMapIntensity: 1.25 });
  // Stones: a mirror-like, faintly cool surface. With the studio reflections this gives each facet
  // its own light or dark flash, which reads as a cut diamond far better than plain white.
  var stoneMat = new THREE.MeshPhysicalMaterial({
    color: 0xf4f8ff,
    metalness: 0.92,
    roughness: 0.02,
    clearcoat: 1,
    clearcoatRoughness: 0,
    envMapIntensity: 2.2,
    flatShading: true,
  });
  ring.object.traverse(function (o) {
    if (!o.isMesh) return;
    var name = (o.name || "") + " " + ((o.material && o.material.name) || "");
    var isStone = STONE_NAME.test(name) || (o.material && o.material.transmission > 0);
    o.material = isStone ? stoneMat : metalMat;
  });

  // Invisible finger: writes depth only, so the back of the ring disappears behind it.
  var finger = new THREE.Mesh(
    new THREE.CylinderGeometry(0.97, 0.97, 8, 40, 1, true),
    new THREE.MeshBasicMaterial({ colorWrite: false, side: THREE.DoubleSide }),
  );
  finger.renderOrder = -1;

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
