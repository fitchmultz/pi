import { fromHtml } from "hast-util-from-html";
import { SKIP, visit } from "unist-util-visit";

function extractHtmlIds(rawHtml) {
	const ids = [];
	visit(fromHtml(rawHtml, { fragment: true }), "element", (node) => {
		const id = node.properties?.id;
		if (typeof id === "string" && id.trim() !== "") {
			ids.push(id.trim().toLowerCase());
		}
		if (node.tagName === "a") {
			const name = node.properties?.name;
			if (typeof name === "string" && name.trim() !== "") {
				ids.push(name.trim().toLowerCase());
			}
		}
	});
	return ids;
}

/** Expose explicit HTML `id` / `<a name>` anchors to `remark-validate-links` via `data.hProperties.id`. */
export default function remarkHtmlAnchors() {
	return (tree) => {
		visit(tree, "html", (node, index, parent) => {
			if (typeof node.value !== "string" || typeof index !== "number" || !parent) return;
			const ids = extractHtmlIds(node.value);
			if (ids.length === 0) return;
			node.data = {
				...node.data,
				hProperties: { ...node.data?.hProperties, id: ids[0] },
			};
			const extras = ids.slice(1).map((id) => ({
				type: "html",
				value: "",
				data: { hProperties: { id } },
			}));
			if (extras.length > 0) {
				parent.children.splice(index + 1, 0, ...extras);
				return [SKIP, index + 1 + extras.length];
			}
		});
	};
}
