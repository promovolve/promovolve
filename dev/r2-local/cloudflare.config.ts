import { bindings, defineConfig } from "cf/config";

export default defineConfig({
	worker: {
		name: "promovolve-r2-local",
		compatibilityDate: "2026-09-20",
		entrypoint: "src/index.js",
		env: {
			BUCKET: bindings.r2({
				name: "promovolve-local",
			}),
		},
	},
});
