function extractHtmlIds(rawHtml) {
	const withoutComments = rawHtml.replace(/<!--[\s\S]*?-->/g, "");
	const ids = [];
	for (const [, tag, attrs] of withoutComments.matchAll(/<([a-zA-Z][\w:-]*)\b([^>]*)>/g)) {
		for (const match of attrs.matchAll(/\bid\s*=\s*(?:"([^"]+)"|'([^']+)'|([^\s>"']+))/gi)) {
			const id = (match[1] ?? match[2] ?? match[3] ?? "").trim().toLowerCase();
			if (id) ids.push(id);
		}
		if (tag.toLowerCase() === "a") {
			for (const match of attrs.matchAll(/\bname\s*=\s*(?:"([^"]+)"|'([^']+)'|([^\s>"']+))/gi)) {
				const name = (match[1] ?? match[2] ?? match[3] ?? "").trim().toLowerCase();
				if (name) ids.push(name);
			}
		}
	}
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
