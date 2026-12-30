import { fromHtml } from "hast-util-from-html";
import { SKIP, visit } from "unist-util-visit";

/** @import {Html, Root} from "mdast" */
/** @param {string} rawHtml */
function extractHtmlIds(rawHtml) {
	/** @type {string[]} */
	const ids = [];
	visit(fromHtml(rawHtml, { fragment: true }), "element", (node) => {
		const id = node.properties.id;
		if (typeof id === "string" && id.trim() !== "") {
			ids.push(id.trim().toLowerCase());
		}
		if (node.tagName === "a") {
			const name = node.properties.name;
			if (typeof name === "string" && name.trim() !== "") {
				ids.push(name.trim().toLowerCase());
			}
		}
	});
	return ids;
}

/**
 * Expose explicit HTML `id` / `<a name>` anchors to `remark-validate-links` via `data.hProperties.id`.
 * @returns {(tree: Root) => void}
 */
export default function remarkHtmlAnchors() {
	return (tree) => {
		visit(tree, "html", (node, index, parent) => {
			if (typeof index !== "number" || !parent) {
				return;
			}
			const [first, ...ids] = extractHtmlIds(node.value);
			if (first === undefined) {
				return;
			}
			const properties = node.data && "hProperties" in node.data ? node.data.hProperties : undefined;
			const hProperties = { ...(typeof properties === "object" ? properties : {}), id: first };
			Object.assign(node, { data: { ...node.data, hProperties } });
			/** @type {Html[]} */
			const extras = ids.map((id) => ({
				type: "html",
				value: "",
				data: { hProperties: { id } },
			}));
			if (extras.length > 0) {
				parent.children.splice(index + 1, 0, ...extras);
				return [SKIP, index + 1 + extras.length];
			}
			return;
		});
	};
}
