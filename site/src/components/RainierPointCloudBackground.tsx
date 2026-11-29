import { useEffect, useRef } from "react";
import type { BufferGeometry, ShaderMaterial, WebGLRenderer } from "three";

type ThreeModule = typeof import("./rainierThree");

// USGS 3DEP elevation crop centered on Mount Rainier, exported as a 512×512 float raster
// for -121.96,46.70,-121.56,47.00 in EPSG:4326, then quantized to little-endian uint16.
// Source service: https://elevation.nationalmap.gov/arcgis/rest/services/3DEPElevation/ImageServer
const GRID_WIDTH = 512;
const GRID_HEIGHT = 512;
const MIN_ELEVATION_METERS = 345.7973327636719;
const MAX_ELEVATION_METERS = 4388.01318359375;
const TERRAIN_WIDTH = 10.3;
const TERRAIN_DEPTH = 15;

const vertexShader = /* glsl */ `
  attribute float aSeed;

  uniform float uMotion;
  uniform float uPixelRatio;
  uniform float uTime;
  uniform vec3 uHighColor;
  uniform vec3 uLowColor;
  uniform vec3 uMidColor;
  uniform vec2 uPointer;

  attribute float aElevation;
  attribute float aShade;

  varying vec3 vPointColor;
  varying float vInfluence;

  void main() {
    vec3 transformed = position;
    float pointerDistance = distance(position.xz, uPointer);
    float influence = (1.0 - smoothstep(0.0, 2.0, pointerDistance)) * uMotion;
    vec2 direction = normalize(position.xz - uPointer + vec2(0.0001));

    transformed.xz += direction * influence * 0.045;
    transformed.y += influence * (0.13 + sin(aSeed * 31.0 + uTime) * 0.025);
    transformed.y += sin(aSeed * 19.0 + uTime * 0.35) * 0.006 * uMotion;

    vec4 viewPosition = modelViewMatrix * vec4(transformed, 1.0);
    gl_Position = projectionMatrix * viewPosition;

    float distanceScale = clamp(9.0 / max(1.0, -viewPosition.z), 0.6, 1.35);
    gl_PointSize = uPixelRatio * (2.2 + influence * 1.8) * distanceScale;

    vec3 lowerColor = mix(uLowColor, uMidColor, clamp(aElevation / 0.55, 0.0, 1.0));
    vec3 upperColor = mix(uMidColor, uHighColor, clamp((aElevation - 0.55) / 0.45, 0.0, 1.0));
    vPointColor = mix(lowerColor, upperColor, step(0.55, aElevation)) * aShade;
    vInfluence = influence;
  }
`;

const fragmentShader = /* glsl */ `
  varying vec3 vPointColor;
  varying float vInfluence;

  void main() {
    float distanceFromCenter = distance(gl_PointCoord, vec2(0.5));
    float circle = 1.0 - smoothstep(0.32, 0.5, distanceFromCenter);

    if (circle <= 0.0) {
      discard;
    }

    gl_FragColor = vec4(vPointColor, circle * (0.58 + vInfluence * 0.24));
  }
`;

function clamp(value: number, minimum: number, maximum: number) {
  return Math.max(minimum, Math.min(maximum, value));
}

function elevationAt(data: Uint16Array, row: number, column: number) {
  const safeRow = clamp(row, 0, GRID_HEIGHT - 1);
  const safeColumn = clamp(column, 0, GRID_WIDTH - 1);
  return data[safeRow * GRID_WIDTH + safeColumn] / 65_535;
}

function buildGeometry(data: Uint16Array, stride: number, three: ThreeModule) {
  const rows = Math.ceil(GRID_HEIGHT / stride);
  const columns = Math.ceil(GRID_WIDTH / stride);
  const pointCount = rows * columns;
  const positions = new Float32Array(pointCount * 3);
  const elevations = new Float32Array(pointCount);
  const seeds = new Float32Array(pointCount);
  const shades = new Float32Array(pointCount);
  let pointIndex = 0;

  for (let row = 0; row < GRID_HEIGHT; row += stride) {
    for (let column = 0; column < GRID_WIDTH; column += stride) {
      const elevation = elevationAt(data, row, column);
      const left = elevationAt(data, row, column - 1);
      const right = elevationAt(data, row, column + 1);
      const top = elevationAt(data, row - 1, column);
      const bottom = elevationAt(data, row + 1, column);
      const shade = clamp(0.78 + (left - right) * 5.2 + (bottom - top) * 3.8, 0.55, 1);
      const offset = pointIndex * 3;

      positions[offset] = (column / (GRID_WIDTH - 1) - 0.5) * TERRAIN_WIDTH;
      positions[offset + 1] = elevation * 2.7 - 0.72;
      positions[offset + 2] = (row / (GRID_HEIGHT - 1) - 0.5) * TERRAIN_DEPTH;
      elevations[pointIndex] = elevation;
      seeds[pointIndex] = ((row * 73_856_093) ^ (column * 19_349_663)) >>> 0;
      seeds[pointIndex] /= 4_294_967_295;
      shades[pointIndex] = shade;
      pointIndex += 1;
    }
  }

  const geometry = new three.BufferGeometry();
  geometry.setAttribute("position", new three.BufferAttribute(positions, 3));
  geometry.setAttribute("aElevation", new three.BufferAttribute(elevations, 1));
  geometry.setAttribute("aSeed", new three.BufferAttribute(seeds, 1));
  geometry.setAttribute("aShade", new three.BufferAttribute(shades, 1));
  geometry.computeBoundingSphere();
  return geometry;
}

function decodeElevationData(buffer: ArrayBuffer) {
  if (buffer.byteLength !== GRID_WIDTH * GRID_HEIGHT * 2) {
    throw new Error("Unexpected Mount Rainier elevation data size");
  }

  const view = new DataView(buffer);
  const data = new Uint16Array(GRID_WIDTH * GRID_HEIGHT);

  for (let index = 0; index < data.length; index += 1) {
    data[index] = view.getUint16(index * 2, true);
  }

  return data;
}

export function RainierPointCloudBackground() {
  const canvasRef = useRef<HTMLCanvasElement>(null);

  useEffect(() => {
    const canvasElement = canvasRef.current;

    if (!canvasElement) {
      return;
    }

    const activeCanvas: HTMLCanvasElement = canvasElement;
    const abortController = new AbortController();
    const reducedMotion = window.matchMedia("(prefers-reduced-motion: reduce)");
    const coarsePointer = window.matchMedia("(pointer: coarse)");
    let frame = 0;
    let renderer: WebGLRenderer | undefined;
    let geometry: BufferGeometry | undefined;
    let material: ShaderMaterial | undefined;
    let stopped = false;
    let baseCameraY = 5.1;

    async function start() {
      try {
        const THREE = await import("./rainierThree");
        const pointerTarget = new THREE.Vector2();
        const pointerCurrent = new THREE.Vector2();
        const lookAtTarget = new THREE.Vector3(0, -1, -0.5);

        if (stopped) {
          return;
        }

        renderer = new THREE.WebGLRenderer({
          alpha: true,
          antialias: false,
          canvas: activeCanvas,
          powerPreference: "high-performance",
        });

        const response = await fetch("/terrain/mount-rainier.elevation.u16", {
          signal: abortController.signal,
        });

        if (!response.ok) {
          throw new Error(`Unable to load Mount Rainier elevation data: ${response.status}`);
        }

        const elevationData = decodeElevationData(await response.arrayBuffer());

        if (stopped) {
          return;
        }

        const scene = new THREE.Scene();
        const camera = new THREE.PerspectiveCamera(37, 1, 0.1, 40);
        const timer = new THREE.Timer();
        const useReducedPointCount = coarsePointer.matches || window.innerWidth < 768;
        geometry = buildGeometry(elevationData, useReducedPointCount ? 2 : 1, THREE);
        material = new THREE.ShaderMaterial({
          blending: THREE.NormalBlending,
          depthTest: true,
          depthWrite: false,
          fragmentShader,
          transparent: true,
          uniforms: {
            uMotion: { value: reducedMotion.matches ? 0 : 1 },
            uPixelRatio: { value: 1 },
            uPointer: { value: new THREE.Vector2(100, 100) },
            uTime: { value: 0 },
            uHighColor: { value: new THREE.Color(0.36, 0.43, 0.5) },
            uLowColor: { value: new THREE.Color(0.12, 0.27, 0.21) },
            uMidColor: { value: new THREE.Color(0.24, 0.27, 0.28) },
          },
          vertexShader,
        });

        const points = new THREE.Points(geometry, material);
        scene.add(points);

        function resize() {
          if (!renderer || !material) {
            return;
          }

          const pixelRatio = Math.min(window.devicePixelRatio || 1, 1.5);
          baseCameraY = 4.8;
          renderer.setPixelRatio(pixelRatio);
          renderer.setSize(window.innerWidth, window.innerHeight, false);
          camera.aspect = window.innerWidth / window.innerHeight;
          camera.position.set(0, baseCameraY, 7);
          camera.updateProjectionMatrix();
          material.uniforms.uPixelRatio.value = pixelRatio;
        }

        function render() {
          if (!renderer || !material || stopped) {
            return;
          }

          if (!reducedMotion.matches) {
            pointerCurrent.lerp(pointerTarget, 0.045);
            camera.position.x = pointerCurrent.x * 0.72;
            camera.position.y +=
              (baseCameraY - pointerCurrent.y * 0.28 - camera.position.y) * 0.035;
            lookAtTarget.set(pointerCurrent.x * 0.12, -1 - pointerCurrent.y * 0.06, -0.5);
            material.uniforms.uPointer.value.set(
              pointerCurrent.x * (TERRAIN_WIDTH / 2),
              -pointerCurrent.y * (TERRAIN_DEPTH / 2),
            );
            timer.update();
            material.uniforms.uTime.value = timer.getElapsed();
          }

          camera.lookAt(lookAtTarget);
          renderer.render(scene, camera);
          frame = window.requestAnimationFrame(render);
        }

        function onPointerMove(event: PointerEvent) {
          if (coarsePointer.matches || reducedMotion.matches) {
            return;
          }

          pointerTarget.set(
            (event.clientX / window.innerWidth) * 2 - 1,
            1 - (event.clientY / window.innerHeight) * 2,
          );
        }

        function onPointerLeave() {
          pointerTarget.set(0, 0);
        }

        function onMotionPreferenceChange() {
          if (!material || !renderer) {
            return;
          }

          material.uniforms.uMotion.value = reducedMotion.matches ? 0 : 1;
          pointerTarget.set(0, 0);
          pointerCurrent.set(0, 0);
          renderer.render(scene, camera);
        }

        function updateThemeColors() {
          if (!material) {
            return;
          }

          const candidates = [
            document.documentElement,
            document.body,
            ...document.querySelectorAll<HTMLElement>('[data-theme], [class*="theme--"]'),
          ];
          const themeSource =
            candidates.find((element) =>
              getComputedStyle(element).getPropertyValue("--squinch-color-primary").trim(),
            ) ?? document.documentElement;
          const styles = getComputedStyle(themeSource);

          const setColor = (uniformName: string, propertyName: string) => {
            const value = styles.getPropertyValue(propertyName).trim();

            if (value) {
              material?.uniforms[uniformName].value.setStyle(value);
            }
          };

          setColor("uLowColor", "--squinch-color-outline");
          setColor("uMidColor", "--squinch-color-on-surface-variant");
          setColor("uHighColor", "--squinch-color-primary");

          if (reducedMotion.matches) {
            renderer?.render(scene, camera);
          }
        }

        const themeObserver = new MutationObserver(updateThemeColors);

        resize();
        updateThemeColors();
        themeObserver.observe(document.documentElement, {
          attributeFilter: ["class", "data-theme"],
          attributes: true,
          childList: true,
          subtree: true,
        });
        window.addEventListener("pointermove", onPointerMove, { passive: true });
        document.documentElement.addEventListener("pointerleave", onPointerLeave);
        window.addEventListener("resize", resize);
        reducedMotion.addEventListener("change", onMotionPreferenceChange);
        render();

        return () => {
          themeObserver.disconnect();
          window.removeEventListener("pointermove", onPointerMove);
          document.documentElement.removeEventListener("pointerleave", onPointerLeave);
          window.removeEventListener("resize", resize);
          reducedMotion.removeEventListener("change", onMotionPreferenceChange);
        };
      } catch (error) {
        if (!abortController.signal.aborted) {
          console.warn("Mount Rainier point-cloud background is unavailable", error);
          activeCanvas.hidden = true;
        }
      }
    }

    let removeListeners: (() => void) | undefined;
    void start().then((cleanup) => {
      removeListeners = cleanup;
    });

    return () => {
      stopped = true;
      abortController.abort();
      removeListeners?.();
      window.cancelAnimationFrame(frame);
      geometry?.dispose();
      material?.dispose();
      renderer?.dispose();
    };
  }, []);

  return (
    <div
      aria-hidden="true"
      className="rainier-point-cloud"
      data-elevation-range={`${MIN_ELEVATION_METERS}-${MAX_ELEVATION_METERS}`}
    >
      <canvas ref={canvasRef} />
    </div>
  );
}
