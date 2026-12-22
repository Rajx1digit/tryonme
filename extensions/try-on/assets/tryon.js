/*
 * Ouros Jewels "Try On Me"
 * Live camera / photo try-on for earrings, pendants and rings.
 * Everything runs in the shopper's browser: no camera frame or photo leaves the device.
 */
(function () {
  "use strict";

  if (window.__ourosTryOnLoaded) return;
  window.__ourosTryOnLoaded = true;

  var TONES = ["white", "yellow", "rose"];
  var TONE_LABEL = { white: "White", yellow: "Yellow", rose: "Rose" };
  var TONE_SWATCH = { white: "#dcdde1", yellow: "#d8b45a", rose: "#e2a68f" };
  var CHAIN_COLOR = { white: "#e6e7ea", yellow: "#d9b24c", rose: "#d99a83" };

  var AVG_IRIS_DISTANCE_MM = 63; // average adult inter-pupil distance
  var DEFAULT_SIZE_MM = { earring: 18, pendant: 14, ring: 20 };
  var AVG_RING_FINGER_MM = 17; // average adult ring-finger width at the base
  var TYPES = ["earring", "pendant", "ring"];

  // Hand landmark indices (MediaPipe hand model).
  var HAND = { wrist: 0, indexMcp: 5, middleMcp: 9, ringMcp: 13, ringPip: 14, pinkyMcp: 17 };

  // Face mesh landmark indices (MediaPipe canonical face model).
  var LM = {
    irisA: 468,
    irisB: 473,
    eyeOuterA: 33,
    eyeOuterB: 263,
    nose: 1,
    faceEdgeA: 234,
    faceEdgeB: 454,
    jawA: 132,
    jawB: 361,
    lowJawA: 172,
    lowJawB: 397,
    chin: 152,
    noseBridge: 168,
  };

  var visionPromise = null;

  /* ---------------------------------------------------------------- utils */

  function el(tag, attrs, children) {
    var node = document.createElement(tag);
    if (attrs) {
      Object.keys(attrs).forEach(function (k) {
        if (k === "class") node.className = attrs[k];
        else if (k === "text") node.textContent = attrs[k];
        else if (k.indexOf("on") === 0) node.addEventListener(k.slice(2), attrs[k]);
        else node.setAttribute(k, attrs[k]);
      });
    }
    (children || []).forEach(function (c) {
      if (c) node.appendChild(c);
    });
    return node;
  }

  function lerp(a, b, t) {
    return { x: a.x + (b.x - a.x) * t, y: a.y + (b.y - a.y) * t };
  }

  function dist(a, b) {
    var dx = a.x - b.x;
    var dy = a.y - b.y;
    var dz = (a.z || 0) - (b.z || 0);
    return Math.sqrt(dx * dx + dy * dy + dz * dz);
  }

  function loadImage(src) {
    return new Promise(function (resolve, reject) {
      var img = new Image();
      img.crossOrigin = "anonymous";
      img.onload = function () {
        resolve(img);
      };
      img.onerror = reject;
      img.src = src;
    });
  }

  /** Exponential smoothing for tracked points so the jewelry doesn't jitter. */
  function Smoother(alpha) {
    this.alpha = alpha;
    this.state = {};
  }
  Smoother.prototype.point = function (key, p) {
    var prev = this.state[key];
    if (!prev || !p) {
      this.state[key] = p;
      return p;
    }
    var a = this.alpha;
    var next = {
      x: prev.x + (p.x - prev.x) * a,
      y: prev.y + (p.y - prev.y) * a,
      z: (prev.z || 0) + ((p.z || 0) - (prev.z || 0)) * a,
    };
    this.state[key] = next;
    return next;
  };
  Smoother.prototype.value = function (key, v) {
    var prev = this.state[key];
    if (prev === undefined || prev === null) {
      this.state[key] = v;
      return v;
    }
    var next = prev + (v - prev) * this.alpha;
    this.state[key] = next;
    return next;
  };
  Smoother.prototype.reset = function () {
    this.state = {};
  };

  /* --------------------------------------------------------- tone choice */

  function availableTones(tryon) {
    if (has3d(tryon)) {
      // A 3D ring is coloured in the browser, so it can show every tone the shop offers for it.
      var offered = tryon.model.tones && tryon.model.tones.length ? tryon.model.tones : TONES;
      return TONES.filter(function (t) {
        return offered.indexOf(t) >= 0;
      });
    }
    var tones = (tryon && tryon.tones) || {};
    return TONES.filter(function (t) {
      return tones[t] && tones[t].url;
    });
  }

  function has3d(tryon) {
    return !!(tryon && tryon.type === "ring" && tryon.model && tryon.model.url);
  }

  /** Pick the tone that matches the shopper's selected variant (Material option). */
  function toneForVariant(variant, available) {
    if (!available.length) return null;
    var text = ((variant && variant.options) || []).join(" ").toLowerCase();
    var wanted = null;
    if (/rose/.test(text)) wanted = "rose";
    else if (/yellow/.test(text)) wanted = "yellow";
    else if (/white|silver|platinum|argentium/.test(text)) wanted = "white";
    else if (/gold/.test(text)) {
      wanted = ["yellow", "rose", "white"].filter(function (t) {
        return available.indexOf(t) >= 0;
      })[0];
    }
    if (wanted && available.indexOf(wanted) >= 0) return wanted;
    return available[0];
  }

  function currentVariantId(root, data) {
    var fromUrl = new URLSearchParams(window.location.search).get("variant");
    if (fromUrl) return Number(fromUrl);
    var section = root.closest("section, .shopify-section") || document;
    var input =
      section.querySelector('form[action*="/cart/add"] [name="id"]') ||
      document.querySelector('form[action*="/cart/add"] [name="id"]');
    if (input && input.value) return Number(input.value);
    return data.product.selectedVariantId;
  }

  function findVariant(data, id) {
    var list = data.product.variants || [];
    for (var i = 0; i < list.length; i++) if (list[i].id === id) return list[i];
    return list[0];
  }

  /* ----------------------------------------------------------- mediapipe */

  function loadVision(assets) {
    if (!visionPromise) {
      visionPromise = import(assets.visionBundle).then(function (mod) {
        return mod.FilesetResolver.forVisionTasks(assets.wasmBase).then(function (fileset) {
          return { mod: mod, fileset: fileset };
        });
      });
      visionPromise.catch(function () {
        visionPromise = null;
      });
    }
    return visionPromise;
  }

  function createDetectors(assets, type) {
    return loadVision(assets).then(function (v) {
      var make = function (Klass, modelUrl, extra, delegate) {
        var opts = {
          baseOptions: { modelAssetPath: modelUrl, delegate: delegate },
          runningMode: "VIDEO",
        };
        Object.keys(extra).forEach(function (k) {
          opts[k] = extra[k];
        });
        return Klass.createFromOptions(v.fileset, opts);
      };
      var withFallback = function (Klass, modelUrl, extra) {
        return make(Klass, modelUrl, extra, "GPU").catch(function () {
          return make(Klass, modelUrl, extra, "CPU");
        });
      };
      var none = Promise.resolve(null);
      var face =
        type === "ring" ? none : withFallback(v.mod.FaceLandmarker, assets.faceModel, { numFaces: 1 });
      var pose =
        type === "pendant"
          ? withFallback(v.mod.PoseLandmarker, assets.poseModel, { numPoses: 1 })
          : none;
      var hand =
        type === "ring"
          ? withFallback(v.mod.HandLandmarker, assets.handModel, {
              numHands: 1,
              // Lower thresholds keep the ring on the finger when the hand moves or the light is poor.
              minHandDetectionConfidence: 0.3,
              minHandPresenceConfidence: 0.3,
              minTrackingConfidence: 0.3,
            })
          : none;
      return Promise.all([face, pose, hand]).then(function (r) {
        return { face: r[0], pose: r[1], hand: r[2], mode: "VIDEO" };
      });
    });
  }

  function setMode(detectors, mode) {
    if (detectors.mode === mode) return Promise.resolve();
    detectors.mode = mode;
    var jobs = [];
    ["face", "pose", "hand"].forEach(function (k) {
      if (detectors[k]) jobs.push(detectors[k].setOptions({ runningMode: mode }));
    });
    return Promise.all(jobs);
  }

  /* ------------------------------------------------------------- placing */

  /** Convert normalized landmarks to canvas pixels. */
  function toPx(lm, w, h) {
    return { x: lm.x * w, y: lm.y * h, z: lm.z * w };
  }

  function computeFace(landmarks, w, h, smooth) {
    var P = function (i) {
      return toPx(landmarks[i], w, h);
    };
    var irisA = P(LM.irisA);
    var irisB = P(LM.irisB);
    var pxPerMm = smooth.value("pxPerMm", dist(irisA, irisB) / AVG_IRIS_DISTANCE_MM);

    var eyeA = P(LM.eyeOuterA);
    var eyeB = P(LM.eyeOuterB);
    var roll = smooth.value("roll", Math.atan2(eyeB.y - eyeA.y, eyeB.x - eyeA.x));

    var edgeA = P(LM.faceEdgeA);
    var edgeB = P(LM.faceEdgeB);
    var nose = P(LM.nose);
    var faceWidth = dist(edgeA, edgeB);

    // How much of each side of the face is visible (head turned left/right).
    var sideA = Math.abs(nose.x - edgeA.x);
    var sideB = Math.abs(edgeB.x - nose.x);

    // Unit vectors along the face: "across" (A->B) and "down".
    var ax = Math.cos(roll);
    var ay = Math.sin(roll);
    var dx = -ay;
    var dy = ax;

    function earAlpha(near, far) {
      var ratio = near / Math.max(far, 1);
      return Math.min(1, Math.max(0, (ratio - 0.45) / 0.25));
    }

    function lobe(edge, jaw, outwardSign, key) {
      // Earlobe sits a little below the jaw corner near the ear and slightly outside the face edge.
      var base = lerp(edge, jaw, 0.62);
      var out = faceWidth * 0.035 * outwardSign;
      var down = faceWidth * 0.06;
      return smooth.point(key, {
        x: base.x + ax * out + dx * down,
        y: base.y + ay * out + dy * down,
      });
    }

    var chin = P(LM.chin);
    var bridge = P(LM.noseBridge);
    var faceHeight = Math.hypot(chin.x - bridge.x, chin.y - bridge.y);

    return {
      pxPerMm: pxPerMm,
      roll: roll,
      faceWidth: faceWidth,
      lobeA: lobe(edgeA, P(LM.jawA), -1, "lobeA"),
      lobeB: lobe(edgeB, P(LM.jawB), 1, "lobeB"),
      // Fade out the far-side earring as the head turns and that ear goes out of sight.
      alphaA: smooth.value("alphaA", earAlpha(sideA, sideB)),
      alphaB: smooth.value("alphaB", earAlpha(sideB, sideA)),
      chin: chin,
      faceHeight: faceHeight,
      jawA: P(LM.lowJawA),
      jawB: P(LM.lowJawB),
      down: { x: dx, y: dy },
    };
  }

  function computeNeck(face, poseLandmarks, w, h, smooth) {
    var base = null;
    var halfWidth = face ? face.faceWidth * 0.26 : null;
    var fromFace = face
      ? {
          // The hollow of the neck sits about 0.4 face-heights below the chin.
          x: face.chin.x + face.down.x * face.faceHeight * 0.4,
          y: face.chin.y + face.down.y * face.faceHeight * 0.4,
        }
      : null;
    var l = poseLandmarks && poseLandmarks[11];
    var r = poseLandmarks && poseLandmarks[12];
    var inFrame = function (p) {
      return p && p.x > 0 && p.x < 1 && p.y > 0 && p.y < 1 && (p.visibility == null || p.visibility > 0.6);
    };
    if (inFrame(l) && inFrame(r)) {
      var lp = toPx(l, w, h);
      var rp = toPx(r, w, h);
      var mid = lerp(lp, rp, 0.5);
      var shoulderWidth = dist(lp, rp);
      var fromPose = { x: mid.x, y: mid.y - shoulderWidth * 0.12 };
      // Trust the shoulders only when they agree with the face.
      if (
        !face ||
        (fromPose.y > face.chin.y + face.faceHeight * 0.3 &&
          fromPose.y < face.chin.y + face.faceHeight * 1.2)
      ) {
        base = fromPose;
      }
    }
    if (!base) base = fromFace;
    if (!base) return null;
    return { base: smooth.point("neck", base), halfWidth: smooth.value("neckHalf", halfWidth) };
  }

  /**
   * Where a ring sits on the ring finger: between the knuckle and the first finger joint,
   * across the finger, sized to the finger's width.
   */
  function computeRingFinger(lms, w, h, smooth) {
    var P = function (i) {
      return toPx(lms[i], w, h);
    };
    var mcp = P(HAND.ringMcp);
    var pip = P(HAND.ringPip);
    // Knuckle spacing is close to finger width and stays steady when the finger bends.
    var knuckleGap = (dist(P(HAND.middleMcp), mcp) + dist(mcp, P(HAND.pinkyMcp))) / 2;
    var phalanx = dist(mcp, pip);
    var fingerWidth = Math.max(knuckleGap * 1.0, phalanx * 0.42);
    var len = Math.max(phalanx, 1);
    // Smooth the direction as a vector so the angle never jumps at +/-180 degrees.
    var dir = smooth.point("ringDir", { x: (pip.x - mcp.x) / len, y: (pip.y - mcp.y) / len });
    // For the 3D ring: finger direction with depth, and the direction out of the back of the hand.
    var len3 = Math.max(Math.hypot(pip.x - mcp.x, pip.y - mcp.y, pip.z - mcp.z), 1);
    var dir3 = smooth.point("ringDir3", {
      x: (pip.x - mcp.x) / len3,
      y: (pip.y - mcp.y) / len3,
      z: (pip.z - mcp.z) / len3,
    });
    var wr = P(HAND.wrist);
    var a = P(HAND.indexMcp);
    var b = P(HAND.pinkyMcp);
    var ux = a.x - wr.x, uy = a.y - wr.y, uz = a.z - wr.z;
    var vx = b.x - wr.x, vy = b.y - wr.y, vz = b.z - wr.z;
    var n = { x: uy * vz - uz * vy, y: uz * vx - ux * vz, z: ux * vy - uy * vx };
    if (n.z > 0) n = { x: -n.x, y: -n.y, z: -n.z }; // show the top of the ring towards the camera
    var nl = Math.max(Math.hypot(n.x, n.y, n.z), 1e-6);
    var normal = smooth.point("ringNormal", { x: n.x / nl, y: n.y / nl, z: n.z / nl });
    return {
      center: smooth.point("ringPos", lerp(mcp, pip, 0.5)),
      angle: Math.atan2(dir.y, dir.x),
      fingerWidth: smooth.value("ringWidth", fingerWidth),
      dir3: dir3,
      normal: normal,
    };
  }

  /** A faint hand outline that shows the shopper where to hold their hand. */
  function drawHandGuide(ctx, w, h) {
    var s = Math.min(w, h) / 100; // guide units: 100 = shorter canvas side
    var cx = w / 2;
    var top = h / 2 - 42 * s;
    ctx.save();
    ctx.lineWidth = Math.max(2, s * 0.6);
    ctx.strokeStyle = "rgba(255,255,255,0.9)";
    ctx.fillStyle = "rgba(255,255,255,0.12)";
    ctx.setLineDash([s * 2.2, s * 1.6]);
    ctx.lineCap = "round";
    ctx.lineJoin = "round";
    var finger = function (x, y, len, width, angle) {
      ctx.save();
      ctx.translate(x, y);
      ctx.rotate(angle || 0);
      ctx.beginPath();
      ctx.moveTo(-width / 2, 0);
      ctx.lineTo(-width / 2, -len + width / 2);
      ctx.arc(0, -len + width / 2, width / 2, Math.PI, 0);
      ctx.lineTo(width / 2, 0);
      ctx.closePath();
      ctx.fill();
      ctx.stroke();
      ctx.restore();
    };
    var palmTop = top + 40 * s;
    // index, middle, ring, little
    finger(cx - 13 * s, palmTop + 2 * s, 27 * s, 8 * s, -0.12);
    finger(cx - 4 * s, palmTop, 31 * s, 8.4 * s, -0.03);
    finger(cx + 5.5 * s, palmTop + 1 * s, 28 * s, 8 * s, 0.06);
    finger(cx + 14 * s, palmTop + 5 * s, 21 * s, 7 * s, 0.18);
    // thumb
    finger(cx - 17 * s, palmTop + 22 * s, 20 * s, 8.5 * s, -0.85);
    // palm
    ctx.beginPath();
    var pw = 36 * s;
    var ph = 34 * s;
    var r = 8 * s;
    var x0 = cx - pw / 2 - 0.5 * s;
    var y0 = palmTop;
    ctx.moveTo(x0 + r, y0);
    ctx.lineTo(x0 + pw - r, y0);
    ctx.quadraticCurveTo(x0 + pw, y0, x0 + pw, y0 + r);
    ctx.lineTo(x0 + pw - 2 * s, y0 + ph);
    ctx.lineTo(x0 + 4 * s, y0 + ph);
    ctx.lineTo(x0, y0 + r);
    ctx.quadraticCurveTo(x0, y0, x0 + r, y0);
    ctx.fill();
    ctx.stroke();
    // where the ring goes
    ctx.setLineDash([]);
    ctx.strokeStyle = "rgba(216,180,90,0.95)";
    ctx.lineWidth = Math.max(3, s * 1.2);
    ctx.save();
    ctx.translate(cx + 5.5 * s, palmTop - 6 * s);
    ctx.rotate(0.06);
    ctx.beginPath();
    ctx.moveTo(-4.6 * s, 0);
    ctx.lineTo(4.6 * s, 0);
    ctx.stroke();
    ctx.restore();
    ctx.restore();
  }

  /* --------------------------------------------------------------- modal */

  function TryOn(root, data) {
    this.root = root;
    this.data = data;
    this.tryon = data.tryon || {};
    this.type = TYPES.indexOf(this.tryon.type) >= 0 ? this.tryon.type : "earring";
    this.tones = availableTones(this.tryon);
    this.tone = toneForVariant(findVariant(data, currentVariantId(root, data)), this.tones);
    this.images = {};
    this.loaded = {};
    this.sizeScale = 1;
    this.smooth = new Smoother(0.45);
    this.detectors = null;
    this.stream = null;
    this.photo = null;
    this.running = false;
    this.lastResult = null;
    this.lastHandAt = 0;
    this.lastFinger = null;
    this.guideShown = false;
    var touch = window.matchMedia && window.matchMedia("(pointer: coarse)").matches;
    // On phones a ring is easier with the back camera (other hand free); everything else starts with the selfie camera.
    this.facing = this.type === "ring" && touch ? "environment" : "user";
    this.build();
  }

  TryOn.prototype.build = function () {
    var self = this;
    var s = this.data.settings || {};

    this.canvas = el("canvas", { class: "ouros-tryon__canvas", "aria-label": "Try-on preview" });
    this.video = el("video", { playsinline: "", muted: "", autoplay: "" });
    this.video.muted = true;
    this.status = el("div", { class: "ouros-tryon__status", role: "status" });
    this.fileInput = el("input", { type: "file", accept: "image/*", class: "ouros-tryon__file" });
    this.fileInput.addEventListener("change", function () {
      if (self.fileInput.files && self.fileInput.files[0]) self.usePhoto(self.fileInput.files[0]);
      self.fileInput.value = "";
    });

    this.toneBar = el("div", { class: "ouros-tryon__tones", role: "radiogroup", "aria-label": "Metal tone" });
    this.tones.forEach(function (t) {
      var b = el(
        "button",
        {
          type: "button",
          class: "ouros-tryon__tone",
          role: "radio",
          "data-tone": t,
          onclick: function () {
            self.setTone(t);
          },
        },
        [
          el("span", { class: "ouros-tryon__swatch", style: "background:" + TONE_SWATCH[t] }),
          el("span", { text: TONE_LABEL[t] }),
        ],
      );
      self.toneBar.appendChild(b);
    });
    if (this.tones.length < 2) this.toneBar.hidden = true;

    var sizeInput = el("input", {
      type: "range",
      min: "70",
      max: "140",
      value: "100",
      "aria-label": "Adjust size",
    });
    sizeInput.addEventListener("input", function () {
      self.sizeScale = Number(sizeInput.value) / 100;
      if (self.photo) self.renderPhoto();
    });

    this.cameraBtn = el("button", {
      type: "button",
      class: "ouros-tryon__chip",
      text: "Use camera",
      onclick: function () {
        self.startCamera();
      },
    });
    var photoBtn = el("button", {
      type: "button",
      class: "ouros-tryon__chip",
      text: "Upload a photo",
      onclick: function () {
        self.fileInput.click();
      },
    });
    var flipBtn = el("button", {
      type: "button",
      class: "ouros-tryon__chip",
      text: "Switch camera",
      "aria-label": "Switch between front and back camera",
      onclick: function () {
        self.facing = self.facing === "user" ? "environment" : "user";
        self.stopCamera();
        self.startCamera();
      },
    });
    var snapBtn = el("button", {
      type: "button",
      class: "ouros-tryon__chip",
      text: "Save picture",
      onclick: function () {
        self.snapshot();
      },
    });
    var cartBtn = s.addToCart
      ? el("button", {
          type: "button",
          class: "ouros-tryon__primary",
          text: "Add to cart",
          onclick: function () {
            self.addToCart();
          },
        })
      : null;

    var hint = {
      earring: "Face the camera and tuck your hair behind your ears.",
      pendant: "Hold the camera a little further away so your neck and shoulders are visible.",
      ring: "Hold up the back of your hand with your fingers spread. The ring goes on your ring finger.",
    }[this.type];

    this.dialog = el(
      "div",
      {
        class: "ouros-tryon__dialog",
        role: "dialog",
        "aria-modal": "true",
        "aria-label": "Try on " + this.data.product.title,
      },
      [
        el("div", { class: "ouros-tryon__header" }, [
          el("div", { class: "ouros-tryon__title", text: this.data.product.title }),
          el("button", {
            type: "button",
            class: "ouros-tryon__close",
            "aria-label": "Close",
            text: "×",
            onclick: function () {
              self.close();
            },
          }),
        ]),
        el("div", { class: "ouros-tryon__stage" }, [this.canvas, this.status]),
        el("div", { class: "ouros-tryon__hint", text: hint }),
        this.toneBar,
        el("label", { class: "ouros-tryon__size" }, [el("span", { text: "Size" }), sizeInput]),
        el("div", { class: "ouros-tryon__actions" }, [this.cameraBtn, flipBtn, photoBtn, snapBtn, cartBtn]),
        el("p", { class: "ouros-tryon__privacy", text: s.privacyText || "" }),
        this.fileInput,
      ],
    );
    this.overlay = el("div", { class: "ouros-tryon__overlay", hidden: "" }, [this.dialog]);
    this.overlay.addEventListener("click", function (e) {
      if (e.target === self.overlay) self.close();
    });
    this.onKey = function (e) {
      if (e.key === "Escape") self.close();
    };
    document.body.appendChild(this.overlay);
    this.markTone();
  };

  TryOn.prototype.setStatus = function (text) {
    this.status.textContent = text || "";
    this.status.hidden = !text;
  };

  TryOn.prototype.markTone = function () {
    var self = this;
    Array.prototype.forEach.call(this.toneBar.children, function (b) {
      var on = b.getAttribute("data-tone") === self.tone;
      b.classList.toggle("is-active", on);
      b.setAttribute("aria-checked", on ? "true" : "false");
    });
  };

  TryOn.prototype.setTone = function (tone) {
    this.tone = tone;
    this.markTone();
    var self = this;
    this.loadToneImage(tone).then(function () {
      if (self.photo) self.renderPhoto();
    });
  };

  TryOn.prototype.loadToneImage = function (tone) {
    var self = this;
    if (this.ring3d) this.ring3d.setTone(tone);
    if (!this.images[tone]) {
      var info = (this.tryon.tones || {})[tone];
      if (!info || !info.url) return Promise.resolve(null);
      this.images[tone] = loadImage(info.url).then(function (img) {
        self.loaded[tone] = img;
        return img;
      });
    }
    return this.images[tone];
  };

  TryOn.prototype.open = function () {
    var self = this;
    // Follow the shopper's current Material choice each time the popup opens.
    this.tone = toneForVariant(
      findVariant(this.data, currentVariantId(this.root, this.data)),
      this.tones,
    );
    this.markTone();
    this.overlay.hidden = false;
    document.documentElement.classList.add("ouros-tryon-open");
    document.addEventListener("keydown", this.onKey);
    this.setStatus("Loading try-on…");
    var prep = Promise.all([
      this.loadToneImage(this.tone),
      this.prepare3d(),
      this.detectors
        ? Promise.resolve(this.detectors)
        : createDetectors(this.data.assets, this.type).then(function (d) {
            self.detectors = d;
            return d;
          }),
    ]);
    prep
      .then(function () {
        if (!self.overlay.hidden) self.startCamera();
      })
      .catch(function (err) {
        console.error("[Ouros Try On]", err);
        self.setStatus("Sorry, the try-on could not load. Please check your connection and try again.");
      });
  };

  /** Load the 3D ring when the product has one. Falls back to the photo overlay if 3D can't load. */
  TryOn.prototype.prepare3d = function () {
    var self = this;
    if (!has3d(this.tryon) || this.ring3d) return Promise.resolve(this.ring3d);
    if (!this.ring3dPromise) {
      var a = this.data.assets;
      this.ring3dPromise = import(a.ring3d)
        .then(function (mod) {
          return mod.createRing3D({
            three: a.three,
            gltfLoader: a.gltfLoader,
            modelUrl: self.tryon.model.url,
          });
        })
        .then(function (r) {
          self.ring3d = r;
          r.setTone(self.tone);
          return r;
        })
        .catch(function (err) {
          console.warn("[Ouros Try On] 3D ring could not load; using the photo instead", err);
          self.ring3dPromise = Promise.resolve(null);
          return null;
        });
    }
    return this.ring3dPromise;
  };

  TryOn.prototype.close = function () {
    this.stopCamera();
    this.overlay.hidden = true;
    document.documentElement.classList.remove("ouros-tryon-open");
    document.removeEventListener("keydown", this.onKey);
  };

  TryOn.prototype.stopCamera = function () {
    this.running = false;
    if (this.stream) {
      this.stream.getTracks().forEach(function (t) {
        t.stop();
      });
      this.stream = null;
    }
    this.video.srcObject = null;
  };

  TryOn.prototype.startCamera = function () {
    var self = this;
    if (!navigator.mediaDevices || !navigator.mediaDevices.getUserMedia) {
      this.setStatus("Your browser can't open the camera here. Use “Upload a photo” instead.");
      return;
    }
    this.photo = null;
    this.guideShown = false;
    this.lastFinger = null;
    this.smooth.reset();
    this.setStatus("Starting camera…");
    navigator.mediaDevices
      .getUserMedia({
        video: { facingMode: { ideal: this.facing }, width: { ideal: 1280 }, height: { ideal: 720 } },
        audio: false,
      })
      .then(function (stream) {
        if (self.overlay.hidden) {
          stream.getTracks().forEach(function (t) {
            t.stop();
          });
          return;
        }
        self.stream = stream;
        self.video.srcObject = stream;
        return self.video.play().then(function () {
          return setMode(self.detectors, "VIDEO");
        });
      })
      .then(function () {
        if (!self.stream) return;
        self.setStatus("");
        self.running = true;
        self.loop();
      })
      .catch(function (err) {
        console.warn("[Ouros Try On] camera", err);
        self.setStatus("Camera not available. You can use “Upload a photo” instead.");
      });
  };

  TryOn.prototype.loop = function () {
    var self = this;
    if (!this.running) return;
    var v = this.video;
    if (v.readyState >= 2 && v.videoWidth) {
      var w = v.videoWidth;
      var h = v.videoHeight;
      if (this.canvas.width !== w) this.canvas.width = w;
      if (this.canvas.height !== h) this.canvas.height = h;
      var ts = performance.now();
      var d = this.detectors;
      var faceRes = d.face ? d.face.detectForVideo(v, ts) : null;
      var poseRes = d.pose ? d.pose.detectForVideo(v, ts) : null;
      var handRes = d.hand ? d.hand.detectForVideo(v, ts) : null;
      this.draw(v, w, h, faceRes, poseRes, handRes, this.facing === "user");
    }
    requestAnimationFrame(function () {
      self.loop();
    });
  };

  TryOn.prototype.usePhoto = function (file) {
    var self = this;
    this.stopCamera();
    this.setStatus("Reading photo…");
    var url = URL.createObjectURL(file);
    loadImage(url)
      .then(function (img) {
        URL.revokeObjectURL(url);
        // Keep processing fast on phones: cap the long side.
        var scale = Math.min(1, 1600 / Math.max(img.naturalWidth, img.naturalHeight));
        var c = document.createElement("canvas");
        c.width = Math.round(img.naturalWidth * scale);
        c.height = Math.round(img.naturalHeight * scale);
        c.getContext("2d").drawImage(img, 0, 0, c.width, c.height);
        self.photo = c;
        return setMode(self.detectors, "IMAGE");
      })
      .then(function () {
        self.smooth.reset();
        var d = self.detectors;
        var faceRes = d.face ? d.face.detect(self.photo) : null;
        var poseRes = d.pose ? d.pose.detect(self.photo) : null;
        var handRes = d.hand ? d.hand.detect(self.photo) : null;
        self.photoResults = { face: faceRes, pose: poseRes, hand: handRes };
        var found =
          self.type === "ring"
            ? handRes && handRes.landmarks && handRes.landmarks.length
            : faceRes && faceRes.faceLandmarks && faceRes.faceLandmarks.length;
        var missing =
          self.type === "ring"
            ? "We couldn't find a hand in this photo. Try a photo of the back of your hand with fingers spread."
            : "We couldn't find a face in this photo. Try a front-facing photo.";
        self.setStatus(found ? "" : missing);
        self.renderPhoto();
      })
      .catch(function (err) {
        console.warn("[Ouros Try On] photo", err);
        self.setStatus("That photo couldn't be opened. Please try another one.");
      });
  };

  TryOn.prototype.renderPhoto = function () {
    if (!this.photo) return;
    var w = this.photo.width;
    var h = this.photo.height;
    this.canvas.width = w;
    this.canvas.height = h;
    this.smooth.reset();
    var r = this.photoResults || {};
    this.draw(this.photo, w, h, r.face, r.pose, r.hand, false);
  };

  TryOn.prototype.draw = function (source, w, h, faceRes, poseRes, handRes, mirror) {
    var ctx = this.canvas.getContext("2d");
    ctx.save();
    ctx.clearRect(0, 0, w, h);
    if (mirror) {
      // Selfie view: show the shopper as in a mirror.
      ctx.translate(w, 0);
      ctx.scale(-1, 1);
    }
    ctx.drawImage(source, 0, 0, w, h);

    var img = this.loaded[this.tone];
    if (this.type === "ring") {
      var hands = handRes && handRes.landmarks;
      var now = performance.now();
      var live = !this.photo;
      if (hands && hands.length) {
        this.lastFinger = computeRingFinger(hands[0], w, h, this.smooth);
        this.lastHandAt = now;
      } else if (!live || now - this.lastHandAt > 400) {
        // Keep the ring in place through short tracking drop-outs, then let go.
        this.lastFinger = null;
        this.smooth.reset();
      }
      if (this.ring3d) {
        var f = this.lastFinger;
        var pose = f
          ? { center: f.center, dir: f.dir3, normal: f.normal, radius: (f.fingerWidth * 0.8 * this.sizeScale) / 2 }
          : null;
        if (pose) this.matchLighting(source, f);
        var layer = this.ring3d.render(w, h, pose);
        if (pose) this.composite3d(ctx, layer, w, h, f);
      } else if (img && this.lastFinger) {
        this.drawRing(ctx, img, this.lastFinger);
      }
      ctx.restore();
      if (live) {
        var showGuide = !this.lastFinger;
        if (showGuide) drawHandGuide(ctx, w, h);
        if (showGuide !== this.guideShown) {
          this.guideShown = showGuide;
          this.setStatus(showGuide ? "Place the back of your hand inside the outline, fingers spread." : "");
        }
      }
      return;
    }

    var faces = faceRes && faceRes.faceLandmarks;
    var face = faces && faces.length ? computeFace(faces[0], w, h, this.smooth) : null;
    var poses = poseRes && poseRes.landmarks;

    if (img && face) {
      if (this.type === "earring") this.drawEarrings(ctx, img, face);
      else this.drawPendant(ctx, img, face, computeNeck(face, poses && poses[0], w, h, this.smooth));
    }
    ctx.restore();
  };

  TryOn.prototype.itemSizePx = function (img, pxPerMm) {
    var widthMm = Number(this.tryon.widthMm) || DEFAULT_SIZE_MM[this.type];
    var w = widthMm * pxPerMm * this.sizeScale;
    return { w: w, h: (w * img.naturalHeight) / img.naturalWidth };
  };

  TryOn.prototype.drawEarrings = function (ctx, img, face) {
    var size = this.itemSizePx(img, face.pxPerMm);
    // Drops hang with gravity, so they only follow part of the head tilt.
    var angle = face.roll * 0.35;
    var drawOne = function (p, flip, alpha) {
      if (alpha < 0.05) return;
      ctx.save();
      ctx.globalAlpha = alpha;
      ctx.translate(p.x, p.y);
      ctx.rotate(angle);
      if (flip) ctx.scale(-1, 1);
      ctx.shadowColor = "rgba(0,0,0,0.25)";
      ctx.shadowBlur = size.w * 0.08;
      ctx.shadowOffsetY = size.w * 0.03;
      // The hook / post point is the top centre of the cut-out.
      ctx.drawImage(img, -size.w / 2, -size.w * 0.08, size.w, size.h);
      ctx.restore();
    };
    drawOne(face.lobeA, false, face.alphaA);
    drawOne(face.lobeB, true, face.alphaB);
  };

  /**
   * Measure the light on the skin around the ring (every few frames) so the 3D ring can be made
   * as bright, and tinted like, the camera picture.
   */
  TryOn.prototype.matchLighting = function (source, finger) {
    this.lightFrame = (this.lightFrame || 0) + 1;
    if (this.light && this.lightFrame % 8 !== 1) return;
    var c = this.lightCanvas || (this.lightCanvas = document.createElement("canvas"));
    c.width = 12;
    c.height = 12;
    var g = c.getContext("2d", { willReadFrequently: true });
    var r = finger.fingerWidth * 1.6;
    try {
      g.drawImage(source, finger.center.x - r, finger.center.y - r, r * 2, r * 2, 0, 0, 12, 12);
      var d = g.getImageData(0, 0, 12, 12).data;
      var sum = [0, 0, 0];
      for (var i = 0; i < d.length; i += 4) {
        sum[0] += d[i];
        sum[1] += d[i + 1];
        sum[2] += d[i + 2];
      }
      var n = d.length / 4;
      var m = [sum[0] / n / 255, sum[1] / n / 255, sum[2] / n / 255];
      var lum = 0.2126 * m[0] + 0.7152 * m[1] + 0.0722 * m[2];
      var avg = (m[0] + m[1] + m[2]) / 3 || 1;
      var next = {
        // Average skin in good light is about 0.55 bright; follow the room, within limits.
        exposure: Math.min(1.05, Math.max(0.6, lum / 0.6)),
        tint: [m[0] / avg, m[1] / avg, m[2] / avg],
      };
      var prev = this.light;
      var k = prev ? 0.3 : 1;
      this.light = prev
        ? {
            exposure: prev.exposure + (next.exposure - prev.exposure) * k,
            tint: prev.tint.map(function (t, j) {
              return t + (next.tint[j] - t) * k;
            }),
          }
        : next;
      this.ring3d.setExposure(this.light.exposure);
    } catch (e) {
      this.light = { exposure: 1, tint: [1, 1, 1] };
    }
  };

  /** Draw the 3D ring like it is in the photo: shadow on the skin, room colour, camera softness. */
  TryOn.prototype.composite3d = function (ctx, layer, w, h, finger) {
    var fw = finger.fingerWidth;
    var canFilter = "filter" in ctx;
    var tmp = this.tintCanvas || (this.tintCanvas = document.createElement("canvas"));
    if (tmp.width !== w) tmp.width = w;
    if (tmp.height !== h) tmp.height = h;
    var t = tmp.getContext("2d");
    t.globalCompositeOperation = "copy";
    t.drawImage(layer, 0, 0);
    // Take on a little of the room's colour (warm lamps, cool daylight...).
    var tint = (this.light && this.light.tint) || [1, 1, 1];
    t.globalCompositeOperation = "source-atop";
    t.fillStyle =
      "rgba(" +
      Math.round(Math.min(1, tint[0] * 0.6) * 255) +
      "," +
      Math.round(Math.min(1, tint[1] * 0.6) * 255) +
      "," +
      Math.round(Math.min(1, tint[2] * 0.6) * 255) +
      ",0.07)";
    t.fillRect(0, 0, w, h);
    // Depth: the band turns away from the camera towards the sides of the finger and gets darker
    // there, like real metal curving round a finger.
    var ax = Math.cos(finger.angle + Math.PI / 2);
    var ay = Math.sin(finger.angle + Math.PI / 2);
    var half = fw * 0.55;
    var g = t.createLinearGradient(
      finger.center.x - ax * half,
      finger.center.y - ay * half,
      finger.center.x + ax * half,
      finger.center.y + ay * half,
    );
    g.addColorStop(0, "rgba(20,14,10,0.55)");
    g.addColorStop(0.22, "rgba(20,14,10,0.18)");
    g.addColorStop(0.5, "rgba(20,14,10,0)");
    g.addColorStop(0.78, "rgba(20,14,10,0.18)");
    g.addColorStop(1, "rgba(20,14,10,0.55)");
    t.fillStyle = g;
    t.fillRect(0, 0, w, h);
    t.globalCompositeOperation = "source-over";

    if (canFilter) {
      // Soft contact shadow just below the band.
      ctx.save();
      ctx.filter = "blur(" + Math.max(1, fw * 0.07).toFixed(1) + "px) brightness(0)";
      ctx.globalAlpha = 0.38;
      ctx.drawImage(tmp, 0, fw * 0.07);
      ctx.restore();
    }
    ctx.save();
    // Match the camera: a touch of softness so the ring isn't sharper than the skin around it.
    if (canFilter) ctx.filter = "blur(" + Math.max(0.3, w / 3000).toFixed(2) + "px) contrast(1.12)";
    ctx.drawImage(tmp, 0, 0);
    ctx.restore();
  };

  TryOn.prototype.drawRing = function (ctx, img, finger) {
    var widthMm = Number(this.tryon.widthMm) || DEFAULT_SIZE_MM.ring;
    var fw = finger.fingerWidth * this.sizeScale; // finger edge to edge, in canvas pixels
    var w = fw * (widthMm / AVG_RING_FINGER_MM);
    var h = (w * img.naturalHeight) / img.naturalWidth;

    // Build the ring on a scratch canvas so it can be shaped to the finger before drawing.
    var pad = 4;
    var cw = Math.ceil(w + pad * 2);
    var chh = Math.ceil(h + pad * 2);
    var off = this.ringCanvas || (this.ringCanvas = document.createElement("canvas"));
    if (off.width !== cw) off.width = cw;
    if (off.height !== chh) off.height = chh;
    var o = off.getContext("2d");
    o.save();
    o.clearRect(0, 0, cw, chh);
    o.globalCompositeOperation = "source-over";
    o.drawImage(img, pad, pad, w, h);

    var cx = cw / 2;
    var left = cx - fw / 2;
    // 1) The band disappears round the sides of the finger: fade it out at the finger edges.
    var fade = o.createLinearGradient(left, 0, left + fw, 0);
    fade.addColorStop(0, "rgba(0,0,0,0)");
    fade.addColorStop(0.05, "rgba(0,0,0,0.85)");
    fade.addColorStop(0.12, "rgba(0,0,0,1)");
    fade.addColorStop(0.88, "rgba(0,0,0,1)");
    fade.addColorStop(0.95, "rgba(0,0,0,0.85)");
    fade.addColorStop(1, "rgba(0,0,0,0)");
    o.globalCompositeOperation = "destination-in";
    o.fillStyle = fade;
    o.fillRect(0, 0, cw, chh);
    // 2) Metal curving away from the light gets darker towards the finger edges.
    var shade = o.createLinearGradient(left, 0, left + fw, 0);
    shade.addColorStop(0, "rgba(0,0,0,0.45)");
    shade.addColorStop(0.25, "rgba(0,0,0,0)");
    shade.addColorStop(0.75, "rgba(0,0,0,0)");
    shade.addColorStop(1, "rgba(0,0,0,0.45)");
    o.globalCompositeOperation = "source-atop";
    o.fillStyle = shade;
    o.fillRect(0, 0, cw, chh);
    o.restore();

    ctx.save();
    ctx.translate(finger.center.x, finger.center.y);
    // The photo's band runs left to right, so turn it to lie across the finger.
    ctx.rotate(finger.angle + Math.PI / 2);
    // A soft contact shadow on the skin just below the band.
    var sh = ctx.createLinearGradient(0, -fw * 0.02, 0, fw * 0.16);
    sh.addColorStop(0, "rgba(40,20,10,0)");
    sh.addColorStop(0.4, "rgba(40,20,10,0.22)");
    sh.addColorStop(1, "rgba(40,20,10,0)");
    ctx.fillStyle = sh;
    ctx.fillRect(-fw * 0.42, -fw * 0.02, fw * 0.84, fw * 0.18);
    ctx.shadowColor = "rgba(0,0,0,0.3)";
    ctx.shadowBlur = w * 0.05;
    ctx.shadowOffsetY = w * 0.02;
    ctx.drawImage(off, -cw / 2, -chh / 2);
    ctx.restore();
  };

  TryOn.prototype.drawPendant = function (ctx, img, face, neck) {
    if (!neck) return;
    var pxPerMm = face.pxPerMm;
    var size = this.itemSizePx(img, pxPerMm);
    var dropMm = Number(this.tryon.dropMm) || Number((this.data.settings || {}).chainDropMm) || 45;
    var bail = { x: neck.base.x, y: neck.base.y + dropMm * pxPerMm };

    if (!this.tryon.includesChain) {
      // Draw a fine chain from the sides of the neck down to the pendant.
      var top = neck.base.y - neck.halfWidth * 0.9;
      var leftTop = { x: neck.base.x - neck.halfWidth, y: top };
      var rightTop = { x: neck.base.x + neck.halfWidth, y: top };
      ctx.save();
      ctx.lineWidth = Math.max(1.2, 0.9 * pxPerMm);
      ctx.lineCap = "round";
      ctx.strokeStyle = CHAIN_COLOR[this.tone] || CHAIN_COLOR.white;
      ctx.shadowColor = "rgba(0,0,0,0.3)";
      ctx.shadowBlur = 2;
      ctx.beginPath();
      ctx.moveTo(leftTop.x, leftTop.y);
      ctx.quadraticCurveTo(leftTop.x + neck.halfWidth * 0.1, bail.y, bail.x, bail.y);
      ctx.quadraticCurveTo(rightTop.x - neck.halfWidth * 0.1, bail.y, rightTop.x, rightTop.y);
      ctx.stroke();
      ctx.restore();
    }

    ctx.save();
    ctx.shadowColor = "rgba(0,0,0,0.3)";
    ctx.shadowBlur = size.w * 0.1;
    ctx.shadowOffsetY = size.w * 0.04;
    if (this.tryon.includesChain) {
      // Photo already shows the chain: its top edge sits around the neck.
      var top2 = neck.base.y - neck.halfWidth * 0.9;
      ctx.drawImage(img, bail.x - size.w / 2, top2, size.w, size.h);
    } else {
      ctx.drawImage(img, bail.x - size.w / 2, bail.y - size.w * 0.05, size.w, size.h);
    }
    ctx.restore();
  };

  TryOn.prototype.snapshot = function () {
    var self = this;
    if (!this.canvas.width) return;
    this.canvas.toBlob(
      function (blob) {
        if (!blob) return;
        var name = (self.data.product.title || "try-on").replace(/[^a-z0-9]+/gi, "-") + ".jpg";
        var file = new File([blob], name, { type: "image/jpeg" });
        if (navigator.canShare && navigator.canShare({ files: [file] })) {
          navigator.share({ files: [file], title: self.data.product.title }).catch(function () {});
          return;
        }
        var a = document.createElement("a");
        a.href = URL.createObjectURL(blob);
        a.download = name;
        document.body.appendChild(a);
        a.click();
        setTimeout(function () {
          URL.revokeObjectURL(a.href);
          a.remove();
        }, 1000);
      },
      "image/jpeg",
      0.92,
    );
  };

  TryOn.prototype.addToCart = function () {
    var section = this.root.closest("section, .shopify-section") || document;
    var form =
      section.querySelector('form[action*="/cart/add"]') ||
      document.querySelector('form[action*="/cart/add"]');
    var submit = form && form.querySelector('[type="submit"], button[name="add"]');
    this.close();
    if (submit) submit.click();
    else if (form) form.requestSubmit ? form.requestSubmit() : form.submit();
  };

  /* ---------------------------------------------------------------- init */

  function init(root) {
    if (root.__ourosTryOn) return;
    var cfgNode = root.querySelector("[data-ouros-tryon-config]");
    if (!cfgNode) return;
    var data;
    try {
      data = JSON.parse(cfgNode.textContent);
    } catch (e) {
      console.error("[Ouros Try On] bad config", e);
      return;
    }
    if (!availableTones(data.tryon).length) return;
    var instance = null;
    root.__ourosTryOn = true;
    root.querySelector("[data-ouros-tryon-open]").addEventListener("click", function () {
      if (!instance) instance = new TryOn(root, data);
      instance.open();
    });
  }

  function initAll() {
    document.querySelectorAll("[data-ouros-tryon]").forEach(init);
  }

  if (document.readyState === "loading") document.addEventListener("DOMContentLoaded", initAll);
  else initAll();
  // Theme editor: re-init when the block is added or moved.
  document.addEventListener("shopify:section:load", initAll);

  // Exposed for automated tests only.
  window.__ourosTryOnInternals = { toneForVariant: toneForVariant, availableTones: availableTones };
})();
