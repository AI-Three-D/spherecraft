// planet/GameLoopDriver.js
//
// The game's frame loop: FPS counter, update and render, the loading screen's
// progress until the world is revealed, and an optional per-frame script (the
// diagnostics' scripted camera). Moved from planet/index.html.

import { FrameLoop } from './FrameLoop.js';
import { loadingScreen, showGraphicsFailure, updateLoadingScreen } from './ui/LoadingScreen.js';

/**
 * Start the frame loop for an engine that has started.
 * @param {{ gameEngine: object, isDebugMode: () => boolean, frameScript?: ((engine: object) => boolean) | null }} options
 * frameScript runs each frame until it returns true.
 */
export function startGameLoop({ gameEngine, isDebugMode, frameScript = null }) {
    // Start game loop
    let frameCount = 0;
    let fpsTime = 0;
    let loadingHidden = false;
    let renderFailure=null;

    function gameLoop(currentTime, deltaTime) {
        if (!gameEngine.isGameActive) {
            gameEngine.frameLoop.stop();
            return;
        }
        if(gameEngine.renderer.backend.deviceLoss||renderFailure) {
            gameEngine.frameLoop.stop();
            showGraphicsFailure();
            return;
        }
        
        // FPS counter
        frameCount++;
        fpsTime += deltaTime;
        if (fpsTime >= 1.0) {
            if (isDebugMode()) {
                document.getElementById('fps').textContent = Math.round(frameCount / fpsTime);
            }
            frameCount = 0;
            fpsTime = 0;
        }
        

        
        const clampedDelta = Math.min(deltaTime, 0.1);
        gameEngine.update(clampedDelta);
        if (frameScript?.(gameEngine)) frameScript = null;
        gameEngine.adaptiveQuality.observeCamera(gameEngine.camera, currentTime);
        gameEngine.updateAdaptiveQuality(currentTime);
        gameEngine.render(clampedDelta)?.catch(error=>{
            renderFailure=error;
            console.error('Game render failed:',error);
        });

        const loadingStatus = gameEngine.getLoadingStatus?.();
        if (loadingStatus && !loadingHidden) {
            updateLoadingScreen(loadingStatus);
            if (loadingStatus.complete) {
                loadingHidden = true;
                loadingScreen.style.transition = 'opacity 0.7s ease, visibility 0.7s ease';
                loadingScreen.style.opacity = '0';
                loadingScreen.style.visibility = 'hidden';
                setTimeout(() => {
                    if(!gameEngine.renderer.backend.deviceLoss&&!renderFailure) {
                        loadingScreen.style.display = 'none';
                        document.getElementById('controls-guide').classList.add('visible');
                    }
                }, 720);
            }
        }
        
    }

    const resetFrameTiming = () => {
        frameCount = 0;
        fpsTime = 0;
        gameEngine._fps = 0;
        gameEngine._fpsFrames = 0;
        gameEngine._fpsLastSample = performance.now();
        gameEngine.adaptiveQuality.reset();
    };
    gameEngine.frameLoop = new FrameLoop({
        onFrame: gameLoop,
        beforeFrame: currentTime => gameEngine.updateAdaptiveQuality(currentTime),
        getMaxFps: () => gameEngine.adaptiveQuality.state.maxFps,
        onPause: () => {
            resetFrameTiming();
            gameEngine.inputManager.reset();
        },
        onResume: () => {
            resetFrameTiming();
            gameEngine.handleResize();
        },
    });
    gameEngine.frameLoop.start();
}
