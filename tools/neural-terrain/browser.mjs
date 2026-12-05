import process from 'node:process';
import puppeteer from 'puppeteer-core';

export async function launchTerrainLab() {
    return puppeteer.launch({
        executablePath: process.env.CHROME_PATH ?? '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
        headless: true,
        args: ['--enable-unsafe-webgpu', '--enable-dawn-features=allow_unsafe_apis', '--disable-background-timer-throttling'],
    });
}

export const labUrl = new URL('/neural_terrain_lab/', process.env.LAB_URL ?? 'http://127.0.0.1:8000').href;
