// Standalone simulation runner (no HTTP).
const { createStore } = require("./engine/store");
const { runSimulation } = require("./simulateEngine");

const store = createStore();
const summary = runSimulation(store, { seed: 42 });

// eslint-disable-next-line no-console
console.log(JSON.stringify(summary.counts, null, 2));

