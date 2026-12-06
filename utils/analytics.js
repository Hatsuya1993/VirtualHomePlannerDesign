import { customEvent } from "vexo-analytics";

// Vexo only tracks screen views on its own. These custom events record what
// people actually do on those screens (scan a plan, save a design, buy Pro),
// so the dashboard can count completions rather than visits.
//
// Keep names snake_case and props flat (strings, numbers, booleans): Vexo
// filters and charts on top-level values only.
export const track = (name, props = {}) => {
    if (!process.env.EXPO_PUBLIC_VEXO_API_KEY) return;
    try {
        customEvent(name, props);
    } catch {
        // analytics must never break the app
    }
};

// Whole seconds since `start` (a Date.now() value), for timing slow steps.
export const secondsSince = (start) => Math.round((Date.now() - start) / 1000);
