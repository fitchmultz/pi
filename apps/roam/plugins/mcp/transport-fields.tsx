// How an MCP server is reached, as rows a person fills in; shared by the Make form and the Settings part.

import {
	ActionRow,
	InputRow,
	PickRow,
	RowList,
	RowNote,
	SwitchRow,
	useMessages,
	ValueRow,
} from "@earendil-works/pi-roam/v1/web";
import { useMemo } from "react";
import type { McpTransport } from "./contract.ts";
import { messages } from "./messages.ts";
import { type ConfigRow, configRows, draftOf, originOf, type TransportDraft } from "./transport-draft.ts";

/** The rows: see the file's head. */
export function TransportFields({
	value,
	onChange,
}: {
	readonly value: TransportDraft;
	readonly onChange: (next: TransportDraft) => void;
}) {
	const { t } = useMessages(messages);
	const rows = configRows(value);
	const allRows = value.kind === "stdio" ? (value.env ?? []) : (value.headers ?? []);
	const update = (next: readonly ConfigRow[]) => {
		if (value.kind === "stdio") return onChange({ ...value, env: next });
		const origin = originOf(value.url);
		const hidden = (value.headers ?? []).filter(
			(row) => row.inheritedOrigin !== undefined && row.inheritedOrigin !== origin,
		);
		onChange({ ...value, headers: [...hidden, ...next] });
	};
	const options = useMemo(
		() => [
			{ value: "http" as const, label: t("http") },
			{ value: "stdio" as const, label: t("stdio") },
		],
		[t],
	);
	return (
		<>
			<RowList data={{ "data-mcp-transport": value.kind }}>
				<PickRow
					data={{ "data-mcp-kind": "" }}
					label={t("connectsThrough")}
					onPick={(kind) => onChange({ ...value, kind })}
					options={options}
					presentation="dropdown"
					value={value.kind}
				/>
				{value.kind === "http" ? (
					<InputRow
						data={{ "data-mcp-url": "" }}
						label={t("url")}
						onChange={(url) => onChange({ ...value, url })}
						placeholder={t("urlPlaceholder")}
						value={value.url}
					/>
				) : (
					<>
						<InputRow
							data={{ "data-mcp-command": "" }}
							label={t("command")}
							onChange={(command) => onChange({ ...value, command })}
							placeholder={t("commandPlaceholder")}
							value={value.command}
						/>
						<InputRow
							data={{ "data-mcp-folder": "" }}
							label={t("folder")}
							onChange={(folder) => onChange({ ...value, folder })}
							placeholder={t("folderPlaceholder")}
							value={value.folder}
						/>
					</>
				)}
			</RowList>
			{value.kind === "stdio" ? <RowNote>{t("stdioLine")}</RowNote> : null}
			{rows.some((row) => !row.useSecret) ? <RowNote>{t("literalNote")}</RowNote> : null}
			{rows.map((row) => {
				const change = (edit: Partial<ConfigRow>) =>
					update(rows.map((item) => (item === row ? { ...row, ...edit } : item)));
				return (
					<RowList key={row.id}>
						<InputRow
							label={t(value.kind === "http" ? "headerName" : "envName")}
							value={row.name}
							onChange={(name) => change({ name })}
						/>
						<SwitchRow
							label={t("useSecret")}
							checked={row.useSecret}
							onChange={(useSecret) => change({ useSecret })}
						/>
						{row.useSecret ? (
							<>
								<InputRow
									label={t("secretName")}
									value={row.secret}
									onChange={(secret) => change({ secret })}
								/>
								<InputRow label={t("secretKey")} value={row.key} onChange={(key) => change({ key })} />
							</>
						) : (
							<InputRow
								label={t("literalValue")}
								secret
								value={row.literal}
								onChange={(literal) => change({ literal })}
							/>
						)}
						<ActionRow label={t("removeValue")} onChoose={() => update(rows.filter((item) => item !== row))} />
					</RowList>
				);
			})}
			<RowList>
				<ActionRow
					label={t(value.kind === "http" ? "addHeader" : "addEnv")}
					onChoose={() => {
						const id = allRows.reduce((max, row) => Math.max(max, row.id), -1) + 1;
						update([...rows, { id, name: "", useSecret: false, literal: "", secret: "", key: "" }]);
					}}
				/>
			</RowList>
		</>
	);
}

/** How `transport` reaches the server, as values (see the file's head). */
export function TransportRows({ transport }: { readonly transport: McpTransport }) {
	const { t } = useMessages(messages);
	const shown = draftOf(transport);
	return (
		<RowList data={{ "data-mcp-transport": shown.kind }}>
			<ValueRow label={t("connectsThrough")} value={t(shown.kind)} />
			{shown.kind === "http" ? (
				<ValueRow data={{ "data-mcp-url": "" }} label={t("url")} value={shown.url} />
			) : (
				<>
					<ValueRow data={{ "data-mcp-command": "" }} label={t("command")} value={shown.command} />
					<ValueRow
						data={{ "data-mcp-folder": "" }}
						label={t("folder")}
						value={shown.folder === "" ? t("folderPlaceholder") : shown.folder}
					/>
				</>
			)}
			{configRows(shown).map(({ id, name, useSecret, secret, key }) => (
				<ValueRow
					key={id}
					label={name}
					value={useSecret ? `secret:${secret}${key === "" ? "" : `/${key}`}` : "••••••"}
				/>
			))}
		</RowList>
	);
}
