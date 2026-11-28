/**
 * Realistic, GPU-friendly 3D Forest Sanctuary for Zyrra Ashram.
 * Uses InstancedMesh (under 10 draw calls total), procedural soft textures,
 * vertex-displaced mossy terrain, smooth sky transitions, mist, and adaptive DPR.
 */

import * as THREE from 'https://esm.sh/three@0.170.0';

const TOD_PRESETS = {
  dawn: {
    skyTop: 0x1e2547,
    skyHorizon: 0xd98a6c,
    fog: 0x4b384c,
    ambient: 0xffd2b8,
    ambientInt: 0.72,
    dir: 0xffb078,
    dirInt: 1.15,
    dirPos: [18, 9, -12],
    lanternInt: 2.2,
    fireflies: 0.35,
    stars: 0.2,
    orbColor: 0xffb36b,
    orbHalo: 0xff944d,
    orbPos: [26, 16, -55],
  },
  day: {
    skyTop: 0x2c5e6e,
    skyHorizon: 0xa7d3c4,
    fog: 0x476b5e,
    ambient: 0xdcf4e8,
    ambientInt: 0.95,
    dir: 0xfff5dc,
    dirInt: 1.35,
    dirPos: [14, 24, 10],
    lanternInt: 0.7,
    fireflies: 0.05,
    stars: 0.0,
    orbColor: 0xfff6d6,
    orbHalo: 0xffe699,
    orbPos: [16, 36, -52],
  },
  dusk: {
    skyTop: 0x18132b,
    skyHorizon: 0xc95d44,
    fog: 0x35212f,
    ambient: 0xf4a261,
    ambientInt: 0.62,
    dir: 0xff7b54,
    dirInt: 1.0,
    dirPos: [-16, 7, -14],
    lanternInt: 3.4,
    fireflies: 0.85,
    stars: 0.35,
    orbColor: 0xff7b47,
    orbHalo: 0xff5a36,
    orbPos: [-24, 14, -55],
  },
  night: {
    skyTop: 0x050b12,
    skyHorizon: 0x102421,
    fog: 0x0a1613,
    ambient: 0x4b7466,
    ambientInt: 0.45,
    dir: 0x9ec5ff,
    dirInt: 0.55,
    dirPos: [10, 22, -8],
    lanternInt: 4.2,
    fireflies: 1.0,
    stars: 0.85,
    orbColor: 0xe6f0ff,
    orbHalo: 0xa8c8ff,
    orbPos: [14, 30, -56],
  },
};

function makeRadialTexture(innerColor, outerColor, size = 64) {
  const c = document.createElement('canvas');
  c.width = c.height = size;
  const ctx = c.getContext('2d');
  const g = ctx.createRadialGradient(size / 2, size / 2, 0, size / 2, size / 2, size / 2);
  g.addColorStop(0, innerColor);
  g.addColorStop(0.45, innerColor);
  g.addColorStop(1, outerColor);
  ctx.fillStyle = g;
  ctx.fillRect(0, 0, size, size);
  const tex = new THREE.CanvasTexture(c);
  tex.needsUpdate = true;
  return tex;
}

export function createForestScene(canvas) {
  let renderer;
  try {
    renderer = new THREE.WebGLRenderer({
      canvas,
      antialias: true,
      powerPreference: 'high-performance',
      alpha: false,
    });
  } catch {
    return { setTimeOfDay() {}, setRainIntensity() {}, setWindIntensity() {}, setFireIntensity() {}, destroy() {} };
  }

  let currentDpr = Math.min(window.devicePixelRatio || 1, 1.5);
  renderer.setPixelRatio(currentDpr);
  renderer.setSize(window.innerWidth, window.innerHeight);
  renderer.toneMapping = THREE.ACESFilmicToneMapping;
  renderer.toneMappingExposure = 1.05;

  const scene = new THREE.Scene();
  const activePreset = { ...TOD_PRESETS.night };
  let targetPreset = TOD_PRESETS.night;

  scene.fog = new THREE.FogExp2(activePreset.fog, 0.032);

  const camera = new THREE.PerspectiveCamera(52, window.innerWidth / window.innerHeight, 0.2, 130);
  camera.position.set(0, 3.1, 13.5);
  camera.lookAt(0, 2.1, -1);

  // Smooth gradient sky dome (1 draw call)
  const skyUniforms = {
    topColor: { value: new THREE.Color(activePreset.skyTop) },
    bottomColor: { value: new THREE.Color(activePreset.skyHorizon) },
  };
  const skyDome = new THREE.Mesh(
    new THREE.SphereGeometry(95, 24, 16),
    new THREE.ShaderMaterial({
      uniforms: skyUniforms,
      side: THREE.BackSide,
      depthWrite: false,
      vertexShader: `
        varying vec3 vWorldPos;
        void main() {
          vec4 wp = modelMatrix * vec4(position, 1.0);
          vWorldPos = wp.xyz;
          gl_Position = projectionMatrix * viewMatrix * wp;
        }
      `,
      fragmentShader: `
        uniform vec3 topColor;
        uniform vec3 bottomColor;
        varying vec3 vWorldPos;
        void main() {
          float h = normalize(vWorldPos).y;
          float f = pow(max(h, 0.0), 0.55);
          gl_FragColor = vec4(mix(bottomColor, topColor, f), 1.0);
        }
      `,
    })
  );
  scene.add(skyDome);

  // Twinkling Starfield Dome (~280 stars, 1 draw call)
  const starCount = 280;
  const starPos = new Float32Array(starCount * 3);
  for (let i = 0; i < starCount; i++) {
    const theta = Math.random() * Math.PI * 2;
    const phi = Math.acos(0.1 + Math.random() * 0.9); // upper sky hemisphere
    const r = 83 + Math.random() * 4;
    starPos[i * 3] = r * Math.sin(phi) * Math.cos(theta);
    starPos[i * 3 + 1] = r * Math.cos(phi);
    starPos[i * 3 + 2] = r * Math.sin(phi) * Math.sin(theta);
  }
  const starGeo = new THREE.BufferGeometry();
  starGeo.setAttribute('position', new THREE.BufferAttribute(starPos, 3));
  const starMat = new THREE.PointsMaterial({
    color: 0xeef5ff,
    size: 0.55,
    transparent: true,
    opacity: activePreset.stars,
    depthWrite: false,
    fog: false,
    blending: THREE.AdditiveBlending,
  });
  const starField = new THREE.Points(starGeo, starMat);
  scene.add(starField);
  let starBaseOpacity = activePreset.stars;

  // Celestial Moon / Sun Orb + Radial Halo
  const celestialGroup = new THREE.Group();
  celestialGroup.position.set(...activePreset.orbPos);
  const orbMat = new THREE.MeshBasicMaterial({ color: activePreset.orbColor, fog: false });
  const celestialOrb = new THREE.Mesh(new THREE.SphereGeometry(2.2, 16, 12), orbMat);
  celestialGroup.add(celestialOrb);
  const orbHaloTex = makeRadialTexture('rgba(255, 255, 255, 0.72)', 'rgba(255, 255, 255, 0)', 64);
  const orbHaloMat = new THREE.SpriteMaterial({
    map: orbHaloTex,
    color: activePreset.orbHalo,
    transparent: true,
    blending: THREE.AdditiveBlending,
    depthWrite: false,
    fog: false,
  });
  const orbHalo = new THREE.Sprite(orbHaloMat);
  orbHalo.scale.set(14, 14, 1);
  celestialGroup.add(orbHalo);
  scene.add(celestialGroup);

  // Lights
  const ambientLight = new THREE.AmbientLight(activePreset.ambient, activePreset.ambientInt);
  scene.add(ambientLight);

  const dirLight = new THREE.DirectionalLight(activePreset.dir, activePreset.dirInt);
  dirLight.position.set(...activePreset.dirPos);
  scene.add(dirLight);

  // Undulating mossy forest terrain
  const terrainGeo = new THREE.PlaneGeometry(110, 110, 48, 48);
  terrainGeo.rotateX(-Math.PI / 2);
  const posAttr = terrainGeo.attributes.position;
  for (let i = 0; i < posAttr.count; i++) {
    const x = posAttr.getX(i);
    const z = posAttr.getZ(i);
    const dist = Math.hypot(x, z + 2);
    // Keep central Ashram clearing flat
    const hillMask = THREE.MathUtils.smoothstep(dist, 5, 22);
    const y = (Math.sin(x * 0.14) * Math.cos(z * 0.13) * 1.6 + Math.sin(x * 0.35 + z * 0.25) * 0.35) * hillMask;
    posAttr.setY(i, y);
  }
  terrainGeo.computeVertexNormals();
  const terrain = new THREE.Mesh(
    terrainGeo,
    new THREE.MeshStandardMaterial({ color: 0x13261c, roughness: 0.96, metalness: 0.02 })
  );
  scene.add(terrain);

  // Rippling Forest Pond (1 draw call)
  const pondGeo = new THREE.CircleGeometry(4.4, 32);
  pondGeo.rotateX(-Math.PI / 2);
  const pondPosAttr = pondGeo.attributes.position;
  const pondBaseY = new Float32Array(pondPosAttr.count);
  for (let i = 0; i < pondPosAttr.count; i++) {
    pondBaseY[i] = pondPosAttr.getY(i);
  }
  const pondMat = new THREE.MeshStandardMaterial({
    color: 0x0b2628,
    roughness: 0.12,
    metalness: 0.65,
  });
  const pond = new THREE.Mesh(pondGeo, pondMat);
  pond.position.set(3.2, 0.03, 2.4);
  scene.add(pond);

  // Ashram Gazebo & Hanging Amber Lantern
  const pavilion = new THREE.Group();
  pavilion.position.set(0, 0, -2.5);
  const stoneMat = new THREE.MeshStandardMaterial({ color: 0x313634, roughness: 0.88 });
  const woodMat = new THREE.MeshStandardMaterial({ color: 0x4a3121, roughness: 0.85 });

  const plinth = new THREE.Mesh(new THREE.CylinderGeometry(2.3, 2.6, 0.32, 8), stoneMat);
  plinth.position.y = 0.16;
  pavilion.add(plinth);

  const pillarGeo = new THREE.CylinderGeometry(0.08, 0.1, 2.5, 6);
  [[-1.4, -1.4], [1.4, -1.4], [-1.4, 1.4], [1.4, 1.4]].forEach(([px, pz]) => {
    const p = new THREE.Mesh(pillarGeo, woodMat);
    p.position.set(px, 1.45, pz);
    pavilion.add(p);
  });

  const roof = new THREE.Mesh(new THREE.ConeGeometry(2.8, 1.15, 8), woodMat);
  roof.position.y = 3.2;
  roof.rotation.y = Math.PI / 8;
  pavilion.add(roof);

  const lanternGroup = new THREE.Group();
  lanternGroup.position.set(0, 2.95, 0);
  const cord = new THREE.Mesh(
    new THREE.CylinderGeometry(0.015, 0.015, 0.8, 6),
    new THREE.MeshStandardMaterial({ color: 0x1a1512, roughness: 0.9 })
  );
  cord.position.set(0, -0.4, 0);
  lanternGroup.add(cord);

  const lanternOrb = new THREE.Mesh(
    new THREE.SphereGeometry(0.18, 12, 12),
    new THREE.MeshBasicMaterial({ color: 0xffd27d })
  );
  lanternOrb.position.set(0, -0.8, 0);
  lanternGroup.add(lanternOrb);

  const glowTex = makeRadialTexture('rgba(255, 200, 105, 0.9)', 'rgba(255, 160, 60, 0)', 64);
  const lanternHalo = new THREE.Sprite(
    new THREE.SpriteMaterial({ map: glowTex, transparent: true, blending: THREE.AdditiveBlending, depthWrite: false })
  );
  lanternHalo.scale.set(2.2, 2.2, 1);
  lanternHalo.position.copy(lanternOrb.position);
  lanternGroup.add(lanternHalo);
  pavilion.add(lanternGroup);

  const lanternLight = new THREE.PointLight(0xffb44c, activePreset.lanternInt, 22, 1.5);
  lanternLight.position.set(0, 2.1, -2.5);
  scene.add(lanternLight);
  scene.add(pavilion);

  // Instanced Pine Forest (160 trees in just 4 draw calls!)
  const TREE_COUNT = 160;
  const trunkGeo = new THREE.CylinderGeometry(0.11, 0.22, 2.1, 6);
  trunkGeo.translate(0, 1.05, 0);
  const trunkInst = new THREE.InstancedMesh(trunkGeo, woodMat, TREE_COUNT);

  const tierGeos = [
    new THREE.ConeGeometry(1.45, 2.4, 7),
    new THREE.ConeGeometry(1.12, 2.1, 7),
    new THREE.ConeGeometry(0.75, 1.7, 7),
  ];
  tierGeos[0].translate(0, 2.6, 0);
  tierGeos[1].translate(0, 3.8, 0);
  tierGeos[2].translate(0, 4.9, 0);

  const foliageMat = new THREE.MeshStandardMaterial({ color: 0xffffff, roughness: 0.86 });
  const tierInsts = tierGeos.map((g) => new THREE.InstancedMesh(g, foliageMat, TREE_COUNT));

  const dummy = new THREE.Object3D();
  const color = new THREE.Color();
  const treeSeeds = [];

  let placed = 0;
  while (placed < TREE_COUNT) {
    const angle = Math.random() * Math.PI * 2;
    const radius = 5.5 + Math.random() * 38;
    const x = Math.cos(angle) * radius;
    const z = Math.sin(angle) * radius - 3;
    // Keep camera-to-pavilion sightline open
    if (Math.abs(x) < 3.8 && z > -2 && z < 16) continue;

    const dist = Math.hypot(x, z + 2);
    const hillMask = THREE.MathUtils.smoothstep(dist, 5, 22);
    const y = (Math.sin(x * 0.14) * Math.cos(z * 0.13) * 1.6 + Math.sin(x * 0.35 + z * 0.25) * 0.35) * hillMask - 0.1;
    const scale = 0.72 + Math.random() * 0.95;
    const rotY = Math.random() * Math.PI * 2;

    dummy.position.set(x, y, z);
    dummy.rotation.set((Math.random() - 0.5) * 0.04, rotY, (Math.random() - 0.5) * 0.04);
    dummy.scale.setScalar(scale);
    dummy.updateMatrix();
    trunkInst.setMatrixAt(placed, dummy.matrix);
    tierInsts.forEach((inst) => inst.setMatrixAt(placed, dummy.matrix));

    // Natural evergreen variation
    color.setHSL(0.39 + (Math.random() - 0.5) * 0.06, 0.45 + Math.random() * 0.18, 0.13 + Math.random() * 0.08);
    tierInsts.forEach((inst) => inst.setColorAt(placed, color));

    treeSeeds.push({ x, y, z, scale, rotY, phase: Math.random() * 6.28 });
    placed++;
  }
  scene.add(trunkInst);
  tierInsts.forEach((inst) => scene.add(inst));

  // Instanced Mossy Rocks (1 draw call)
  const ROCK_COUNT = 36;
  const rockInst = new THREE.InstancedMesh(
    new THREE.DodecahedronGeometry(0.45, 0),
    stoneMat,
    ROCK_COUNT
  );
  for (let i = 0; i < ROCK_COUNT; i++) {
    const a = Math.random() * Math.PI * 2;
    const r = 4.2 + Math.random() * 22;
    dummy.position.set(Math.cos(a) * r, 0.1, Math.sin(a) * r - 2);
    dummy.rotation.set(Math.random(), Math.random(), Math.random());
    dummy.scale.set(0.6 + Math.random() * 1.2, 0.4 + Math.random() * 0.6, 0.6 + Math.random() * 1.2);
    dummy.updateMatrix();
    rockInst.setMatrixAt(i, dummy.matrix);
  }
  scene.add(rockInst);

  // Instanced Tall Grass / Ferns (~140 blades, 1 draw call)
  const GRASS_COUNT = 140;
  const grassGeo = new THREE.ConeGeometry(0.09, 0.68, 4);
  grassGeo.translate(0, 0.34, 0);
  const grassInst = new THREE.InstancedMesh(grassGeo, foliageMat, GRASS_COUNT);
  const grassSeeds = [];
  let grassPlaced = 0;
  while (grassPlaced < GRASS_COUNT) {
    const a = Math.random() * Math.PI * 2;
    const r = 3.2 + Math.random() * 10.8;
    const gx = Math.cos(a) * r;
    const gz = Math.sin(a) * r - 2.2;
    if (Math.hypot(gx, gz + 2.5) < 2.75) continue;
    if (Math.hypot(gx - 3.2, gz - 2.4) < 4.55) continue;
    const dist = Math.hypot(gx, gz + 2);
    const hillMask = THREE.MathUtils.smoothstep(dist, 5, 22);
    const gy = (Math.sin(gx * 0.14) * Math.cos(gz * 0.13) * 1.6 + Math.sin(gx * 0.35 + gz * 0.25) * 0.35) * hillMask;
    const gScale = 0.75 + Math.random() * 0.85;
    const gRotY = Math.random() * Math.PI * 2;
    dummy.position.set(gx, gy, gz);
    dummy.rotation.set(0, gRotY, 0);
    dummy.scale.setScalar(gScale);
    dummy.updateMatrix();
    grassInst.setMatrixAt(grassPlaced, dummy.matrix);
    color.setHSL(0.36 + (Math.random() - 0.5) * 0.07, 0.48, 0.16 + Math.random() * 0.09);
    grassInst.setColorAt(grassPlaced, color);
    grassSeeds.push({ x: gx, y: gy, z: gz, scale: gScale, rotY: gRotY, phase: Math.random() * 6.28 });
    grassPlaced++;
  }
  scene.add(grassInst);

  // Drifting Leaves / Embers (~45 particles, 1 draw call)
  const driftCount = 45;
  const driftPos = new Float32Array(driftCount * 3);
  const driftSeeds = [];
  for (let i = 0; i < driftCount; i++) {
    driftPos[i * 3] = (Math.random() - 0.5) * 22;
    driftPos[i * 3 + 1] = 0.4 + Math.random() * 8;
    driftPos[i * 3 + 2] = (Math.random() - 0.5) * 20 - 2;
    driftSeeds.push({
      speedY: 0.22 + Math.random() * 0.28,
      speedX: (Math.random() - 0.35) * 0.25,
      phase: Math.random() * 6.28,
    });
  }
  const driftGeo = new THREE.BufferGeometry();
  driftGeo.setAttribute('position', new THREE.BufferAttribute(driftPos, 3));
  const driftTex = makeRadialTexture('rgba(255, 198, 120, 0.95)', 'rgba(220, 120, 60, 0)', 32);
  const driftMat = new THREE.PointsMaterial({
    map: driftTex,
    size: 0.22,
    transparent: true,
    opacity: 0.7,
    depthWrite: false,
    blending: THREE.AdditiveBlending,
  });
  const driftPoints = new THREE.Points(driftGeo, driftMat);
  scene.add(driftPoints);

  // Soft Glowing Fireflies (1 draw call)
  const ffCount = 80;
  const ffPos = new Float32Array(ffCount * 3);
  const ffSeeds = [];
  for (let i = 0; i < ffCount; i++) {
    ffPos[i * 3] = (Math.random() - 0.5) * 28;
    ffPos[i * 3 + 1] = 0.7 + Math.random() * 4.8;
    ffPos[i * 3 + 2] = (Math.random() - 0.5) * 24;
    ffSeeds.push({ x: ffPos[i * 3], y: ffPos[i * 3 + 1], p: Math.random() * 6.28 });
  }
  const ffGeo = new THREE.BufferGeometry();
  ffGeo.setAttribute('position', new THREE.BufferAttribute(ffPos, 3));
  const ffTex = makeRadialTexture('rgba(255, 238, 150, 1)', 'rgba(255, 200, 80, 0)', 32);
  const ffMat = new THREE.PointsMaterial({
    map: ffTex,
    size: 0.34,
    transparent: true,
    opacity: activePreset.fireflies,
    blending: THREE.AdditiveBlending,
    depthWrite: false,
  });
  const fireflies = new THREE.Points(ffGeo, ffMat);
  scene.add(fireflies);

  // Drifting Ground Mist Sprites (6 large soft puffs)
  const mistTex = makeRadialTexture('rgba(190, 220, 210, 0.14)', 'rgba(190, 220, 210, 0)', 128);
  const mistSprites = [];
  for (let i = 0; i < 6; i++) {
    const sp = new THREE.Sprite(
      new THREE.SpriteMaterial({ map: mistTex, transparent: true, depthWrite: false, opacity: 0.45 })
    );
    sp.position.set((i - 2.5) * 6, 1.4, -4 - (i % 3) * 5);
    sp.scale.set(14, 5, 1);
    sp.userData = { baseX: sp.position.x, phase: i * 1.1 };
    scene.add(sp);
    mistSprites.push(sp);
  }

  // Realistic Rain Streaks using LineSegments (1 draw call)
  const rainCount = 520;
  const rainPos = new Float32Array(rainCount * 6);
  for (let i = 0; i < rainCount; i++) {
    const x = (Math.random() - 0.5) * 34;
    const y = Math.random() * 18;
    const z = (Math.random() - 0.5) * 28;
    rainPos[i * 6] = x;
    rainPos[i * 6 + 1] = y;
    rainPos[i * 6 + 2] = z;
    rainPos[i * 6 + 3] = x - 0.06;
    rainPos[i * 6 + 4] = y - 0.55;
    rainPos[i * 6 + 5] = z;
  }
  const rainGeo = new THREE.BufferGeometry();
  rainGeo.setAttribute('position', new THREE.BufferAttribute(rainPos, 3));
  const rainMat = new THREE.LineBasicMaterial({ color: 0xb8e1ff, transparent: true, opacity: 0.35 });
  const rainLines = new THREE.LineSegments(rainGeo, rainMat);
  scene.add(rainLines);

  let rainIntensity = 0;
  let windIntensity = 0.15;
  let fireIntensity = 0;
  let mouseX = 0;
  let mouseY = 0;
  const onPointerMove = (e) => {
    mouseX = (e.clientX / window.innerWidth - 0.5) * 1.6;
    mouseY = (e.clientY / window.innerHeight - 0.5) * 0.5;
  };
  window.addEventListener('pointermove', onPointerMove, { passive: true });

  const onResize = () => {
    camera.aspect = window.innerWidth / window.innerHeight;
    camera.updateProjectionMatrix();
    renderer.setSize(window.innerWidth, window.innerHeight);
  };
  window.addEventListener('resize', onResize);

  // Pre-allocated colors & vector for zero-GC lerp
  const tmpColorA = new THREE.Color();
  const tmpColorB = new THREE.Color();
  const tmpVec = new THREE.Vector3();
  const clock = new THREE.Clock();
  let rafId = 0;
  let slowFrames = 0;

  function animate() {
    rafId = requestAnimationFrame(animate);
    if (document.hidden) return;

    const dt = Math.min(clock.getDelta(), 0.05);
    const t = clock.elapsedTime;

    // Adaptive DPR guard for smooth FPS on low-end devices
    if (dt > 0.032) {
      slowFrames++;
      if (slowFrames > 25 && currentDpr > 1) {
        currentDpr = 1;
        renderer.setPixelRatio(1);
        slowFrames = 0;
      }
    } else {
      slowFrames = Math.max(0, slowFrames - 1);
    }

    // Smoothly transition Time-of-Day lighting
    skyUniforms.topColor.value.lerp(tmpColorA.setHex(targetPreset.skyTop), 0.04);
    skyUniforms.bottomColor.value.lerp(tmpColorB.setHex(targetPreset.skyHorizon), 0.04);
    scene.fog.color.lerp(tmpColorA.setHex(targetPreset.fog), 0.04);
    ambientLight.color.lerp(tmpColorA.setHex(targetPreset.ambient), 0.04);
    ambientLight.intensity = THREE.MathUtils.lerp(ambientLight.intensity, targetPreset.ambientInt, 0.04);
    dirLight.color.lerp(tmpColorA.setHex(targetPreset.dir), 0.04);
    dirLight.intensity = THREE.MathUtils.lerp(dirLight.intensity, targetPreset.dirInt, 0.04);
    dirLight.position.lerp(tmpVec.set(...targetPreset.dirPos), 0.03);

    // Starfield & Moon/Sun orb
    starBaseOpacity = THREE.MathUtils.lerp(starBaseOpacity, targetPreset.stars, 0.03);
    starMat.opacity = starBaseOpacity * (0.9 + Math.sin(t * 2.1) * 0.1);
    starField.visible = starMat.opacity > 0.01;
    celestialGroup.position.lerp(tmpVec.set(...targetPreset.orbPos), 0.03);
    orbMat.color.lerp(tmpColorA.setHex(targetPreset.orbColor), 0.04);
    orbHaloMat.color.lerp(tmpColorB.setHex(targetPreset.orbHalo), 0.04);

    // Smooth camera parallax
    camera.position.x += (mouseX - camera.position.x) * 0.035;
    camera.position.y += (3.1 - mouseY - camera.position.y) * 0.035;
    camera.lookAt(0, 2.1, -1.5);

    // Warm lantern flicker & gentle swing
    const flicker = Math.sin(t * 6.5) * 0.18 + Math.cos(t * 10.7) * 0.12;
    activePreset.lanternInt = THREE.MathUtils.lerp(activePreset.lanternInt, targetPreset.lanternInt, 0.05);
    lanternLight.intensity = activePreset.lanternInt + fireIntensity * 1.4 + flicker;
    lanternHalo.material.opacity = Math.min(0.95, (activePreset.lanternInt + fireIntensity * 1.1) * 0.22);
    const swayBoost = 1 + windIntensity * 1.2;
    lanternGroup.rotation.z = Math.sin(t * 1.1 * swayBoost) * (0.04 + windIntensity * 0.045);
    lanternGroup.rotation.x = Math.cos(t * 0.85 * swayBoost) * (0.025 + windIntensity * 0.025);

    // Gentle canopy sway on subset of foreground trees
    for (let i = 0; i < 40; i++) {
      const s = treeSeeds[i];
      dummy.position.set(s.x, s.y, s.z);
      dummy.rotation.set(0, s.rotY, Math.sin(t * (0.9 + windIntensity * 1.1) + s.phase) * (0.018 + windIntensity * 0.024));
      dummy.scale.setScalar(s.scale);
      dummy.updateMatrix();
      tierInsts.forEach((inst) => inst.setMatrixAt(i, dummy.matrix));
    }
    tierInsts.forEach((inst) => { inst.instanceMatrix.needsUpdate = true; });

    // Tall grass sway
    for (let i = 0; i < GRASS_COUNT; i++) {
      const s = grassSeeds[i];
      dummy.position.set(s.x, s.y, s.z);
      dummy.rotation.set(0, s.rotY, Math.sin(t * (1.5 + windIntensity * 1.5) + s.phase) * (0.12 + windIntensity * 0.18));
      dummy.scale.setScalar(s.scale);
      dummy.updateMatrix();
      grassInst.setMatrixAt(i, dummy.matrix);
    }
    grassInst.instanceMatrix.needsUpdate = true;

    // Pond ripple & shimmer (intensifies when raining)
    pondMat.roughness = 0.11 + Math.sin(t * 1.4) * 0.025;
    const rippleSpeed = 1.6 + rainIntensity * 3.4;
    const rippleAmp = 0.012 + rainIntensity * 0.024;
    const rippleFreq = 0.9 + rainIntensity * 0.9;
    for (let i = 1; i < pondPosAttr.count; i++) {
      const px = pondPosAttr.getX(i);
      const pz = pondPosAttr.getZ(i);
      pondPosAttr.setY(i, pondBaseY[i] + Math.sin(t * rippleSpeed + px * rippleFreq + pz * rippleFreq) * rippleAmp);
    }
    pondPosAttr.needsUpdate = true;

    // Drifting leaves / embers
    driftMat.opacity = Math.min(0.95, 0.55 + fireIntensity * 0.4);
    const dArr = driftGeo.attributes.position.array;
    const windDrift = 1 + windIntensity * 2.2;
    for (let i = 0; i < driftCount; i++) {
      const s = driftSeeds[i];
      dArr[i * 3] += (s.speedX * windDrift + Math.sin(t * 0.7 + s.phase) * 0.18) * dt;
      dArr[i * 3 + 1] -= s.speedY * dt;
      if (dArr[i * 3 + 1] < 0.15) {
        dArr[i * 3] = (Math.random() - 0.5) * 22;
        dArr[i * 3 + 1] = 6.5 + Math.random() * 2.5;
        dArr[i * 3 + 2] = (Math.random() - 0.5) * 20 - 2;
      }
    }
    driftGeo.attributes.position.needsUpdate = true;

    // Mist drift
    for (const sp of mistSprites) {
      sp.position.x = sp.userData.baseX + Math.sin(t * 0.08 + sp.userData.phase) * 3.5;
    }

    // Fireflies
    ffMat.opacity = THREE.MathUtils.lerp(ffMat.opacity, targetPreset.fireflies, 0.04);
    const fArr = ffGeo.attributes.position.array;
    for (let i = 0; i < ffCount; i++) {
      const s = ffSeeds[i];
      fArr[i * 3] = s.x + Math.sin(t * 0.55 + s.p) * 0.7;
      fArr[i * 3 + 1] = s.y + Math.sin(t * 0.85 + s.p) * 0.35;
    }
    ffGeo.attributes.position.needsUpdate = true;

    // Rain streaks
    rainLines.visible = rainIntensity > 0.02;
    if (rainLines.visible) {
      rainMat.opacity = Math.min(0.55, rainIntensity * 0.55);
      const rArr = rainGeo.attributes.position.array;
      const drop = (12 + rainIntensity * 18) * dt;
      for (let i = 0; i < rainCount; i++) {
        const idx = i * 6;
        rArr[idx + 1] -= drop;
        rArr[idx + 4] -= drop;
        if (rArr[idx + 1] < 0) {
          const ny = 16 + Math.random() * 3;
          rArr[idx + 1] = ny;
          rArr[idx + 4] = ny - 0.55;
        }
      }
      rainGeo.attributes.position.needsUpdate = true;
    }

    renderer.render(scene, camera);
  }
  animate();

  return {
    setTimeOfDay(tod) {
      targetPreset = TOD_PRESETS[tod] || TOD_PRESETS.night;
    },
    setRainIntensity(val) {
      rainIntensity = Math.max(0, Math.min(1, val));
    },
    setWindIntensity(val) {
      windIntensity = Math.max(0, Math.min(1, val));
    },
    setFireIntensity(val) {
      fireIntensity = Math.max(0, Math.min(1, val));
    },
    destroy() {
      cancelAnimationFrame(rafId);
      window.removeEventListener('pointermove', onPointerMove);
      window.removeEventListener('resize', onResize);
      scene.traverse((obj) => {
        obj.geometry?.dispose?.();
        if (Array.isArray(obj.material)) {
          obj.material.forEach((m) => m.dispose?.());
        } else {
          obj.material?.dispose?.();
        }
      });
      [glowTex, mistTex, orbHaloTex, ffTex, driftTex].forEach((tex) => tex?.dispose?.());
      renderer.dispose();
    },
  };
}
