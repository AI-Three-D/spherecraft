// planet/ui/LoadingScreen.js
//
// The loading screen: progress while the world streams in, and the screens shown
// when the graphics device is lost or the game fails to start. Moved from
// planet/index.html.

export const loadingScreen = document.getElementById('loading-screen');
export function showGraphicsFailure() {
    loadingScreen.style.display='flex';
    loadingScreen.style.opacity='1';
    loadingScreen.style.visibility='visible';
    const panel=document.createElement('div');
    panel.style.textAlign='center';
    const title=document.createElement('h2');title.textContent='Graphics device disconnected';
    const text=document.createElement('p');text.textContent='Reload the game to reconnect.';
    const button=document.createElement('button');button.textContent='Reload game';
    button.onclick=()=>location.reload();
    panel.append(title,text,button);loadingScreen.replaceChildren(panel);
}
const loadingTitle = document.getElementById('loading-title');
const loadingText = document.getElementById('loading-text');
const loadingPhase = document.getElementById('loading-phase');
const loadingProgressFill = document.getElementById('loading-progress-fill');
const loadingProgressLabel = document.getElementById('loading-progress-label');
const loadingProgressDetail = document.getElementById('loading-progress-detail');
const loadingVisible = document.getElementById('loading-visible');
const loadingResident = document.getElementById('loading-resident');
const loadingExact = document.getElementById('loading-exact');
const loadingQueue = document.getElementById('loading-queue');

function formatPercent(value) {
    const pct = Math.max(0, Math.min(100, Math.round((Number.isFinite(value) ? value : 0) * 100)));
    return `${pct}%`;
}

export function updateLoadingScreen(status) {
    if (!status) return;
    const stats = status.stats || {};
    const progress = Math.max(0, Math.min(1, status.progress ?? 0));

    loadingTitle.textContent = status.title || 'Preparing world';
    loadingText.textContent = status.detail || 'Initializing terrain systems.';
    loadingPhase.textContent = (status.phase || 'starting').replace(/-/g, ' ');
    loadingProgressFill.style.width = `${(progress * 100).toFixed(1)}%`;
    loadingProgressLabel.textContent = formatPercent(progress);
    loadingProgressDetail.textContent = status.detail || 'Preparing terrain.';
    loadingVisible.textContent = `${stats.visibleTiles ?? 0}`;
    loadingResident.textContent = formatPercent(stats.residentVisibleRatio ?? 0);
    loadingExact.textContent = formatPercent(stats.exactVisibleRatio ?? 0);
    loadingQueue.textContent = `${(stats.pendingGenerations ?? 0) + (stats.activeGenerations ?? 0)}`;
}

export function showInitFailure(error) {
    loadingScreen.innerHTML = `
        <div style="color: #ff4444; text-align: center;">
            <h2>Failed to Initialize</h2>
            <p>${error.message}</p>
            <p style="font-size: 12px; margin-top: 20px;">Check console for details</p>
        </div>
    `;
}
