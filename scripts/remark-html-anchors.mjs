import { fromHtml } from "hast-util-from-html";

function collectHastIds(node, ids) {
	if (!node || typeof node !== "object") return;
	if (node.type === "element") {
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
	}
	if (Array.isArray(node.children)) {
		for (const child of node.children) {
			collectHastIds(child, ids);
		}
	}
}

function extractHtmlIds(rawHtml) {
	const ids = [];
	collectHastIds(fromHtml(rawHtml, { fragment: true }), ids);
	return ids;
}

function annotateParent(parent) {
	if (!Array.isArray(parent?.children)) return;
	for (let i = 0; i < parent.children.length; i++) {
		const node = parent.children[i];
		if (node?.type === "html" && typeof node.value === "string") {
			const ids = extractHtmlIds(node.value);
			if (ids.length > 0) {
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
					parent.children.splice(i + 1, 0, ...extras);
					i += extras.length;
				}
			}
		} else {
			annotateParent(node);
		}
	}
}

/** Expose explicit HTML `id` / `<a name>` anchors to `remark-validate-links` via `data.hProperties.id`. */
export default function remarkHtmlAnchors() {
	return (tree) => {
		annotateParent(tree);
	};
}
