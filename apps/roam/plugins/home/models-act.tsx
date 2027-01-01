// Returning Home shows the person's models. The catalog and the providers stay available without editing defaults.

import { Stack, Text } from "@earendil-works/elanor-react";
import type { ThingId, WorkspaceId } from "@earendil-works/pi-roam/v1";
import { messages as codingMessages } from "@earendil-works/pi-roam/v1/coding";
import type { ModelChoice } from "@earendil-works/pi-roam/v1/harness";
import {
	ModelProvider,
	ModelThinkingLevels,
	type ProviderRows,
	messages as providerMessages,
} from "@earendil-works/pi-roam/v1/providers";
import {
	AddThing,
	ChevronRightIcon,
	KeyIcon,
	RowSheet,
	SearchField,
	SettingsIcon,
	SmartToyIcon,
	useComponent,
	useLinks,
	useMessages,
} from "@earendil-works/pi-roam/v1/web";
import { StartComposer } from "@earendil-works/pi-roam/v1/web/coding";
import { useLivePreference } from "@earendil-works/pi-roam/v1/web/preferences";
import {
	firstOffered,
	listedProviders,
	rankedModels,
	shownChoice,
	switchedModel,
	useModelShortlist,
	useSessionModels,
} from "@earendil-works/pi-roam/v1/web/providers";
import { useId, useMemo, useState } from "react";
import { useChosenModel, useMakesProviders } from "./defaults-act.tsx";
import type { GlobalThing } from "./global-things.ts";
import { messages } from "./messages.ts";
import { Mark } from "./provider-mark.tsx";
import rows from "./value-rows.module.css";

/** A model overview, the session defaults, and provider management. */
export function ModelsRows({
	pi,
	providers,
	defaults,
	onDefaults,
}: {
	readonly pi: WorkspaceId;
	readonly providers: readonly GlobalThing[];
	readonly defaults: GlobalThing | undefined;
	readonly onDefaults: () => void;
}) {
	const { t } = useMessages(messages);
	const offered = useSessionModels(pi, "new");
	const models = offered.kind === "ready" ? offered.rows : undefined;
	const summaryId = useId();
	const links = useLinks();
	const { t: label } = useMessages(providerMessages);
	const listed = useMemo(() => listedProviders(models ?? []), [models]);
	const shortlist = useModelShortlist(listed);
	const [panel, setPanel] = useState<"models" | "providers" | ModelChoice>();
	const [levels] = useLivePreference(ModelThinkingLevels);
	const { t: coding } = useMessages(codingMessages);
	const composer = useComponent(StartComposer);
	const [query, setQuery] = useState("");
	const openProvider = (thing: ThingId) => links.open({ kind: "thing", workspace: pi, thing }, { kind: "settings" });
	const choice = useDefaultsModel(pi, defaults, models);
	const maker = useMakesProviders(pi);
	const [adding, setAdding] = useState(false);

	const catalog = panel === "models" ? (rankedModels(listed, query) ?? listed.flatMap((group) => group.models)) : [];
	const modelRows = (items: typeof catalog) =>
		items.map((item) => {
			const { info, key, provider, providerLabel } = item;
			const account = providers.find((row) => row.thing === provider);
			const choice = switchedModel(null, item, levels);
			return (
				<button
					className={rows.row}
					data-home-model={info.model}
					key={key}
					type="button"
					disabled={!composer || choice === undefined}
					title={coding("newSession")}
					onClick={() => {
						if (choice === undefined) return;
						setQuery("");
						setPanel(choice);
					}}
				>
					<span aria-hidden="true" className={rows.mark}>
						{account ? <Mark kind={account.kind} name={providerLabel} /> : <SmartToyIcon />}
					</span>
					<span className={rows.key}>
						{item.label}
						<span className={rows.detail}>{providerLabel}</span>
					</span>
					{composer ? <ChevronRightIcon /> : null}
				</button>
			);
		});
	const add = maker ? (
		<button className={rows.row} data-home-add-provider="" onClick={() => setAdding(true)} type="button">
			<span aria-hidden="true" className={rows.mark}>
				<KeyIcon />
			</span>
			<span className={`${rows.key} ${rows.link}`}>{t("addProvider")}</span>
			<ChevronRightIcon />
		</button>
	) : null;
	return (
		<>
			<div className={rows.rows}>
				{shortlist ? modelRows(shortlist) : <ProviderList pi={pi} providers={providers} />}
				{shortlist && listed.length ? (
					<button className={rows.row} data-home-all-models="" onClick={() => setPanel("models")} type="button">
						<span aria-hidden="true" className={rows.mark}>
							<SmartToyIcon />
						</span>
						<span className={rows.key}>{label("allModels")}</span>
						<ChevronRightIcon />
					</button>
				) : null}
				<button
					aria-describedby={choice === undefined ? undefined : summaryId}
					aria-label={t("sessionDefaults")}
					className={rows.row}
					data-home-defaults-row=""
					onClick={onDefaults}
					type="button"
				>
					<span aria-hidden="true" className={rows.mark}>
						<SettingsIcon />
					</span>
					<span className={rows.key}>
						{t("sessionDefaults")}
						{choice === undefined ? null : (
							<span className={rows.detail} id={summaryId}>
								{choice.thinking === undefined ? choice.name : `${choice.name} ·\u00a0${choice.thinking}`}
							</span>
						)}
					</span>
					<ChevronRightIcon />
				</button>
				{shortlist ? (
					<button
						className={rows.row}
						data-home-manage-providers=""
						onClick={() => setPanel("providers")}
						type="button"
					>
						<span aria-hidden="true" className={rows.mark}>
							<KeyIcon />
						</span>
						<span className={rows.key}>{t("allProviders")}</span>
						<ChevronRightIcon />
					</button>
				) : (
					add
				)}
			</div>
			{panel !== undefined && panel !== "providers" ? (
				<RowSheet
					Icon={SmartToyIcon}
					title={panel === "models" ? label("allModels") : coding("newSession")}
					line={null}
					onClose={() => {
						setPanel(undefined);
						setQuery("");
					}}
				>
					{() =>
						panel === "models" ? (
							<Stack align="stretch" gap="small">
								<SearchField placeholder={label("search")} value={query} onChange={setQuery} />
								{catalog.length ? (
									<div className={rows.rows}>{modelRows(catalog)}</div>
								) : (
									<Text>{label("noneFound")}</Text>
								)}
							</Stack>
						) : (
							<StartComposer initialModel={panel} place={pi} />
						)
					}
				</RowSheet>
			) : null}
			{panel === "providers" ? (
				<RowSheet Icon={KeyIcon} title={t("allProviders")} line={null} onClose={() => setPanel(undefined)}>
					{() => (
						<div className={rows.rows}>
							{add}
							<ProviderList pi={pi} providers={providers} onOpen={openProvider} />
						</div>
					)}
				</RowSheet>
			) : null}
			{adding ? (
				<AddThing
					kind={ModelProvider}
					onAdded={() => setAdding(false)}
					onClose={() => setAdding(false)}
					workspace={pi}
				/>
			) : null}
		</>
	);
}

/**
 * A row for each of Global's model providers: its mark, its name and how many models it offers (in a value-rows list;
 * also the first run's Connected act's).
 */
export function ProviderList({
	pi,
	providers,
	onOpen,
}: {
	readonly onOpen?: (thing: ThingId) => void;
	readonly pi: WorkspaceId;
	readonly providers: readonly GlobalThing[];
}) {
	const { t } = useMessages(messages);
	const offered = useSessionModels(pi, "new");
	const models = offered.kind === "ready" ? offered.rows : undefined;
	// A provider can be missing while it joins or if access is refused. Only an answered list can be empty.
	const summary = (provider: ThingId) => {
		if (offered.kind === "loading") return t("loadingModels");
		const count = models?.find((row) => row.provider === provider)?.models.length;
		if (count === undefined) return t("modelsUnavailable");
		return count === 0 ? t("noModels") : t("modelsCount", count);
	};
	return providers.map((provider) => {
		const content = (
			<>
				<span aria-hidden="true" className={rows.mark}>
					<Mark kind={provider.kind} name={provider.name} />
				</span>
				<span className={rows.key}>
					{provider.name}
					<span className={rows.detail}>{summary(provider.thing)}</span>
				</span>
			</>
		);
		return onOpen ? (
			<button
				className={rows.row}
				data-home-provider={provider.thing}
				key={provider.thing}
				onClick={() => onOpen(provider.thing)}
				type="button"
			>
				{content}
				<ChevronRightIcon />
			</button>
		) : (
			<div className={rows.row} data-home-provider={provider.thing} key={provider.thing}>
				{content}
			</div>
		);
	});
}

/**
 * The model Session defaults give a new session (the first offered while none is chosen), with its name and, when the
 * model reasons (or is not offered yet), the thinking level it runs at.
 */
function useDefaultsModel(
	pi: WorkspaceId,
	defaults: GlobalThing | undefined,
	models: readonly ProviderRows[] | undefined,
): { readonly name: string; readonly thinking: string | undefined } | undefined {
	const chosen = useChosenModel(pi, defaults);
	const value = chosen === undefined ? undefined : (chosen ?? firstOffered(models));
	if (value === undefined || value === null) return undefined;
	const { name, thinking } = shownChoice(models, value);
	const offered = models
		?.find((row) => row.provider === value.provider)
		?.models.find((model) => model.model === value.model);
	return { name, thinking: offered === undefined || offered.reasoning ? thinking : undefined };
}
