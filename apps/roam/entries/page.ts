// Assemble the shipped browser bundle. The page base does not import plugins; this entry supplies the translations
// plugin's chunk loaders from outside the base. Chord splits the catalogs and still builds the plugin separately.
import { catalogLoadersFacet } from "../plugins/translations/catalog-facet.ts";
import { startRoamPage } from "../src/web/page.tsx";

startRoamPage([catalogLoadersFacet]);
