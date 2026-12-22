/**
 * Converts a ring's 3D file (OBJ, FBX, STL or glTF) to GLB in the browser, before upload.
 * Only the shapes and the part/material names are kept (the names tell metal from stones);
 * colours and textures are dropped, because the try-on sets the metal and stone look itself.
 */
export const MODEL_EXTENSIONS = ["glb", "gltf", "obj", "fbx", "stl"] as const;

// A 1x1 transparent PNG, used in place of any texture an FBX file refers to.
const BLANK_PNG =
  "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNkYAAAAAYAAjCB0C8AAAAASUVORK5CYII=";

export function modelExtension(name: string): string {
  return (name.split(".").pop() || "").toLowerCase();
}

export async function convertToGlb(file: File): Promise<File> {
  const ext = modelExtension(file.name);
  if (ext === "glb") return file;
  if (!(MODEL_EXTENSIONS as readonly string[]).includes(ext)) {
    throw new Error("Please choose a .glb, .gltf, .obj, .fbx or .stl file.");
  }

  const THREE = await import("three");
  const manager = new THREE.LoadingManager();
  manager.setURLModifier(() => BLANK_PNG);

  let root: import("three").Object3D;
  if (ext === "obj") {
    const { OBJLoader } = await import("three/examples/jsm/loaders/OBJLoader.js");
    root = new OBJLoader(manager).parse(await file.text());
  } else if (ext === "fbx") {
    const { FBXLoader } = await import("three/examples/jsm/loaders/FBXLoader.js");
    root = new FBXLoader(manager).parse(await file.arrayBuffer(), "");
  } else if (ext === "stl") {
    const { STLLoader } = await import("three/examples/jsm/loaders/STLLoader.js");
    const geometry = new STLLoader(manager).parse(await file.arrayBuffer());
    root = new THREE.Mesh(geometry, new THREE.MeshStandardMaterial({ name: "Metal" }));
  } else {
    const { GLTFLoader } = await import("three/examples/jsm/loaders/GLTFLoader.js");
    const gltf = await new GLTFLoader(manager).parseAsync(await file.arrayBuffer(), "");
    root = gltf.scene;
  }

  // Keep only shapes and names, and share corner points between faces: CAD exports repeat every
  // corner for every face, which makes the file several times bigger than it needs to be.
  const { mergeVertices } = await import("three/examples/jsm/utils/BufferGeometryUtils.js");
  let meshes = 0;
  root.traverse((o) => {
    const mesh = o as import("three").Mesh;
    if (!mesh.isMesh) return;
    meshes++;
    let geo = mesh.geometry;
    for (const name of Object.keys(geo.attributes)) {
      if (name !== "position" && name !== "normal") geo.deleteAttribute(name);
    }
    if (!geo.attributes.normal) geo.computeVertexNormals();
    // Rounding to 1/1000 of a model unit lets matching corners merge; edges stay sharp
    // because corners with different normals are kept apart.
    geo = mergeVertices(geo, 1e-4);
    mesh.geometry = geo;
    const mats = Array.isArray(mesh.material) ? mesh.material : [mesh.material];
    const plain = mats.map((m) => new THREE.MeshStandardMaterial({ name: m?.name || mesh.name || "Metal" }));
    mesh.material = Array.isArray(mesh.material) ? plain : plain[0];
  });
  if (!meshes) throw new Error("This file has no 3D shapes in it.");

  const { GLTFExporter } = await import("three/examples/jsm/exporters/GLTFExporter.js");
  const glb = (await new GLTFExporter().parseAsync(root, { binary: true })) as ArrayBuffer;
  const base = file.name.replace(/\.[^.]+$/, "");
  return new File([glb], `${base}.glb`, { type: "model/gltf-binary" });
}
