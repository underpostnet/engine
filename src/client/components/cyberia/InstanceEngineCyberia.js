import { BtnIcon } from '../core/BtnIcon.js';
import { Input, InputFile, getFileFromBlobEndpoint } from '../core/Input.js';
import { escapeHtml, htmls, s } from '../core/VanillaJs.js';
import { commonModeratorGuard } from '../core/CommonJs.js';
import { NotificationManager } from '../core/NotificationManager.js';
import { Translate } from '../core/Translate.js';
import { dynamicCol } from '../core/Css.js';
import { DropDown } from '../core/DropDown.js';
import { EditorCrud } from '../core/EditorCrud.js';
import { EditorLayout } from '../core/EditorLayout.js';
import { Modal } from '../core/Modal.js';
import { Tabs } from '../core/Tabs.js';
import { CyberiaInstanceManagement } from '../../services/cyberia-instance/CyberiaInstanceManagement.js';
import { CyberiaInstanceService } from '../../services/cyberia-instance/CyberiaInstanceService.js';
import { CyberiaInstanceConfService } from '../../services/cyberia-instance-conf/CyberiaInstanceConfService.js';
import { CyberiaEntityTypeDefaultService } from '../../services/cyberia-entity-type-default/CyberiaEntityTypeDefaultService.js';
import { CyberiaMapService } from '../../services/cyberia-map/CyberiaMapService.js';
import { CyberiaEconomyService } from '../../services/cyberia-economy/CyberiaEconomyService.js';
import { FileService } from '../../services/file/FileService.js';
import { DefaultManagement } from '../../services/default/DefaultManagement.js';
import { getApiBaseUrl } from '../../services/core/CoreService.js';
import { getQueryParams, isCurrentRoute, listenQueryParamsChange, setQueryParams } from '../core/Router.js';
import { GraphLayoutCyberia } from './GraphLayoutCyberia.js';
import { StudioCyberia } from './StudioCyberia.js';
import { StudioDraftCyberia } from './StudioDraftCyberia.js';
import { resolveGraphLayout, worldPreviewPicture } from './SharedDefaultsCyberia.js';

const ROUTE = 'cyberia-instance-engine';

class InstanceEngineCyberia {
  static currentInstanceId = null;
  static currentInstanceCode = null;
  // The revision of the stored instance the editor loaded; a save names it.
  static currentRevision = 1;
  static crud = null;
  static currentThumbnailId = null;
  static thumbnailDirty = false;
  static portals = [];
  // The saved cells of the graph view; a map without one takes the default cell.
  static mapLayout = [];
  static layoutGraph = null;
  // Name and preview of each map: from the instance map payload, else from the stored map.
  static mapCards = new Map();
  // The map codes whose card is being read.
  static cardLoads = new Set();
  // The draft context the form edits an instance in (StudioDraftCyberia): its owner and id, the instance
  // and map the URL names, what the owner drafts of its maps, the instance as the draft holds it, and the
  // form as it loaded.
  static draft = null;
  // The context, instance and map the form opens or has open; a newer request wins.
  static draftKey = null;
  static draftLoad = 0;
  // Repaints what follows the form: the banner of its draft context.
  static onFormChange = null;
  // The player spawn the form holds: the portal check of a draft context walks from it.
  static spawnOfForm = null;

  /**
   * Opens the editor on an instance, in a draft context when one is named.
   * @param {{instanceCode: string, context?: {kind: 'population'|'saga', id: string}|null}} params
   * @returns {boolean} Whether the host offers the editor.
   */
  static open({ instanceCode, context = null }) {
    return StudioCyberia.open(ROUTE, {
      instanceCode,
      ...(context ? StudioDraftCyberia.query(context.kind, context.id) : StudioDraftCyberia.PARAMS),
    });
  }

  /**
   * The world preview the engine draws from the saved maps, cells and portals: what the universe shows.
   * Opened in a draft context, it is the world as the draft holds it.
   */
  static renderWorldPreview() {
    const slot = s('.instance-engine-world-preview');
    if (!slot) return;
    const { draft } = InstanceEngineCyberia;
    const code = InstanceEngineCyberia.currentInstanceCode;
    const view = draft?.view;
    const key = draft
      ? view
        ? `${draft.kind}:${draft.id}:${code}:${draft.revision}`
        : ''
      : code
        ? `${code}:${InstanceEngineCyberia.currentRevision}`
        : '';
    if (slot.dataset.key === key) return;
    slot.dataset.key = key;
    const paint = (src, caption) => {
      slot.innerHTML = src
        ? html`<img
            src="${src}"
            alt="World preview of ${code}"
            style="max-width:100%;max-height:220px;image-rendering:pixelated;border:1px solid var(--studio-subtle-border);"
            onerror="this.style.display='none';"
          />`
        : '';
      if (caption)
        slot.insertAdjacentHTML('beforeend', html`<div style="font-size:12px;opacity:0.8;">${caption}</div>`);
    };
    if (!key)
      return paint(
        '',
        draft
          ? StudioDraftCyberia.words(draft, { noun: 'instance' }).preview
          : 'Save the instance to draw its world preview.',
      );
    if (!draft)
      return paint(`${getApiBaseUrl(worldPreviewPicture(code))}?revision=${InstanceEngineCyberia.currentRevision}`);
    paint('', StudioCyberia.previewLabel(null));
    draft.worldPicture({ id: draft.id, code, revision: draft.revision }).then((picture) => {
      if (slot.dataset.key === key) paint(picture.url ?? '', StudioCyberia.previewLabel(picture, view.preview));
    });
  }
  /**
   * Reads the card of each map a code names: its name and its stored preview, from the stored map.
   * A map added to the form shows it before the instance is saved; a map that draws nothing shows
   * as empty. A card changes only once its new one arrives.
   */
  static async loadCards(mapCodes) {
    if (mapCodes.length === 0) return InstanceEngineCyberia.renderLayout();
    for (const code of mapCodes) InstanceEngineCyberia.cardLoads.add(code);
    const result = await CyberiaMapService.get({
      filterModel: { code: { filterType: 'set', values: mapCodes } },
      limit: mapCodes.length,
    });
    for (const code of mapCodes) InstanceEngineCyberia.cardLoads.delete(code);
    if (result.status !== 'success') return;
    const stored = new Map(result.data.data.map((map) => [map.code, map]));
    const { draft } = InstanceEngineCyberia;
    for (const code of mapCodes) {
      const map = stored.get(code);
      const preview = map?.preview?._id ?? map?.preview;
      const empty = Boolean(map) && !preview && map.media?.status === 'ready';
      const media = { pending: 'Preview pending', failed: 'Preview unavailable' }[map?.media?.status];
      const name = map?.name || code;
      const drafted = draft?.mapPicture({ id: draft.id, head: draft.head, view: draft.view, code });
      if (drafted) {
        InstanceEngineCyberia.mapCards.set(code, { name, note: StudioCyberia.previewLabel(null), previewUrl: '' });
        drafted.then((picture) => {
          if (InstanceEngineCyberia.draft !== draft) return;
          InstanceEngineCyberia.mapCards.set(code, {
            name,
            note: StudioCyberia.previewLabel(picture, 'draft'),
            previewUrl: picture.url ?? '',
          });
          InstanceEngineCyberia.renderLayout();
        });
        continue;
      }
      InstanceEngineCyberia.mapCards.set(code, {
        name,
        note: !map
          ? 'Not stored here'
          : (media ?? (empty ? 'Empty map' : draft ? StudioCyberia.previewLabel({ state: 'ready' }, 'persisted') : '')),
        previewUrl: preview
          ? getApiBaseUrl({ id: preview, endpoint: 'file/blob' })
          : map && !empty
            ? CyberiaMapService.previewUrl(code)
            : '',
      });
    }
    InstanceEngineCyberia.renderLayout();
  }

  /** The maps of the instance on their cells, with the portals between them. */
  static renderLayout() {
    InstanceEngineCyberia.renderWorldPreview();
    const graph = InstanceEngineCyberia.layoutGraph;
    if (!graph) return;
    const mapCodes = DropDown.Tokens['instance-engine-map-codes-dropdown']?.value ?? [];
    const unread = mapCodes.filter(
      (code) => !InstanceEngineCyberia.mapCards.has(code) && !InstanceEngineCyberia.cardLoads.has(code),
    );
    if (unread.length > 0) InstanceEngineCyberia.loadCards(unread);
    const cells = resolveGraphLayout([...mapCodes], InstanceEngineCyberia.mapLayout, 'mapCode');
    const loops = new Map();
    const pairs = new Map();
    for (const { sourceMapCode: source, targetMapCode: target } of InstanceEngineCyberia.portals) {
      if (source === target) {
        loops.set(source, (loops.get(source) ?? 0) + 1);
        continue;
      }
      const key = [source, target].sort().join('\u0000');
      const pair = pairs.get(key) ?? { source, target, forward: 0, back: 0 };
      if (pair.source === source) pair.forward++;
      else pair.back++;
      pairs.set(key, pair);
    }
    const { draft } = InstanceEngineCyberia;
    const persisted = draft && (draft.view?.persistedMapCodes ?? []);
    const pending = (code) => (persisted && !persisted.includes(code) ? 'Pending association' : '');
    InstanceEngineCyberia.onFormChange?.();
    graph.update({
      nodes: cells.map(({ mapCode, x, y }) => {
        const card = InstanceEngineCyberia.mapCards.get(mapCode);
        return {
          code: mapCode,
          label: card?.name || mapCode,
          sublabel: card?.name && card.name !== mapCode ? mapCode : '',
          note: card ? [card.note, pending(mapCode)].filter(Boolean).join(' · ') : 'Reading the map',
          x,
          y,
          image: card?.previewUrl ?? '',
          loops: loops.get(mapCode) ?? 0,
        };
      }),
      edges: [...pairs.values()].map(({ source, target, forward, back }) => ({
        source: forward > 0 ? source : target,
        target: forward > 0 ? target : source,
        bidirectional: forward > 0 && back > 0,
        label: forward + back > 1 ? `${forward + back} portals` : '',
      })),
      empty: 'Add maps in the Maps tab to lay out the instance.',
      hint: 'Drag a map to a free cell. The layout moves no portal and no entity.',
    });
  }
  static topologyTimer = null;

  /** Checks what the portals of the form connect, a moment after the last change. */
  static checkTopology() {
    clearTimeout(InstanceEngineCyberia.topologyTimer);
    InstanceEngineCyberia.topologyTimer = setTimeout(async () => {
      const panel = s('.instance-engine-topology');
      const mapCodes = [...(DropDown.Tokens['instance-engine-map-codes-dropdown']?.value ?? [])];
      if (!panel) return;
      if (mapCodes.length === 0) return (panel.innerHTML = '');
      const body = {
        mapCodes,
        portals: InstanceEngineCyberia.portals,
        playerSpawn: InstanceEngineCyberia.spawnOfForm?.(),
      };
      const { draft } = InstanceEngineCyberia;
      const result = draft
        ? await draft.topology({ id: draft.id, body })
        : await CyberiaInstanceService.getTopology({ body });
      if (result.status !== 'success') return (panel.textContent = result.message);
      const { maps, portalEntities, connections, unreachable, unresolved, invalid, unconnected } = result.data;
      const cell = ({ sourceMapCode, sourceCellX, sourceCellY }) => `${sourceMapCode} (${sourceCellX}, ${sourceCellY})`;
      const issues = [
        ['Maps a player cannot reach from the spawn', unreachable],
        ['Portals with no portal entity at their source cell', unresolved.map(cell)],
        ['Portals to a map outside the instance', invalid.map((portal) => `${cell(portal)} → ${portal.targetMapCode}`)],
        [
          'Portal entities no portal starts from',
          unconnected.map(({ mapCode, cellX, cellY }) => `${mapCode} (${cellX}, ${cellY})`),
        ],
      ].filter(([, entries]) => entries.length > 0);
      panel.innerHTML = html`<div style="font-weight:bold;">
          Topology · ${maps} maps · ${portalEntities} portal entities · ${connections} connections
        </div>
        ${
          portalEntities === 0
            ? html`<div>
                No map holds a portal entity: place portals in the Map Studio, then run the Portal Connector.
              </div>`
            : ''
        }
        ${
          issues.length > 0
            ? html`<ul style="margin:4px 0;padding-left:18px;color:#ff8a9e;">
                ${issues.map(([label, entries]) => html`<li>${label}: ${entries.join(', ')}</li>`).join('')}
              </ul>`
            : portalEntities > 0
              ? html`<div style="color:var(--studio-positive);">
                  Every map is reachable, and every portal entity leads somewhere.
                </div>`
              : ''
        }`;
    }, 300);
  }

  static renderPortalList(containerId) {
    const container = s(`.${containerId}`);
    if (!container) return;

    const filterSource = s('.instance-engine-filter-source')?.value?.trim().toLowerCase() || '';
    const filterTarget = s('.instance-engine-filter-target')?.value?.trim().toLowerCase() || '';

    const filtered = [];
    InstanceEngineCyberia.portals.forEach((portal, i) => {
      if (filterSource && !(portal.sourceMapCode || '').toLowerCase().includes(filterSource)) return;
      if (filterTarget && !(portal.targetMapCode || '').toLowerCase().includes(filterTarget)) return;
      filtered.push({ portal, i });
    });

    let listHtml = '';
    filtered.forEach(({ portal, i }) => {
      listHtml += html`<div class="fl" style="border-bottom:1px solid var(--studio-subtle-border); padding:4px 0; align-items:center;">
        <div class="in fll" style="flex:1;font-size:12px;font-family:monospace;">
          <span style="color:var(--studio-accent);">${portal.sourceMapCode}</span>
          (${portal.sourceCellX}, ${portal.sourceCellY})
          <span style="margin:0 4px;">&rarr;</span>
          <span style="color:var(--studio-accent-warm);">${portal.targetMapCode}</span>
          ${portal.targetCellX < 0 || portal.targetCellY < 0
            ? '<span style="color:#aaa;">(random)</span>'
            : `(${portal.targetCellX}, ${portal.targetCellY})`}
          <span style="color:var(--studio-positive);margin-left:4px;font-size:11px;"
            >[${portal.portalMode || 'inter-portal'}]</span
          >
        </div>
        <div class="in fll" style="display:flex;gap:3px;">
          <button
            class="btn-instance-engine-load-portal"
            data-index="${i}"
            style="cursor:pointer;background:#36a;color:#fff;border:none;padding:2px 8px;font-size:12px;"
          >
            <i class="fa-solid fa-clone"></i>
          </button>
          <button
            class="btn-instance-engine-remove-portal"
            data-index="${i}"
            style="cursor:pointer;background:#a00;color:#fff;border:none;padding:2px 8px;font-size:12px;"
          >
            <i class="fa-solid fa-trash"></i>
          </button>
        </div>
      </div>`;
    });

    if (!listHtml)
      listHtml = `<div style="color:#888;font-size:13px;">${
        InstanceEngineCyberia.portals.length > 0 ? 'No matching portals.' : 'No portals added yet.'
      }</div>`;

    htmls(`.${containerId}`, listHtml);

    container.querySelectorAll('.btn-instance-engine-remove-portal').forEach((btn) => {
      btn.onclick = () => {
        const idx = parseInt(btn.dataset.index);
        InstanceEngineCyberia.portals.splice(idx, 1);
        InstanceEngineCyberia.renderPortalList(containerId);
      };
    });
    InstanceEngineCyberia.renderLayout();
    InstanceEngineCyberia.checkTopology();

    container.querySelectorAll('.btn-instance-engine-load-portal').forEach((btn) => {
      btn.onclick = () => {
        const idx = parseInt(btn.dataset.index);
        const portal = InstanceEngineCyberia.portals[idx];
        if (!portal) return;
        if (s('.instance-engine-source-map-code'))
          s('.instance-engine-source-map-code').value = portal.sourceMapCode || '';
        if (s('.instance-engine-source-cell-x')) s('.instance-engine-source-cell-x').value = portal.sourceCellX || 0;
        if (s('.instance-engine-source-cell-y')) s('.instance-engine-source-cell-y').value = portal.sourceCellY || 0;
        if (s('.instance-engine-target-map-code'))
          s('.instance-engine-target-map-code').value = portal.targetMapCode || '';
        if (s('.instance-engine-target-cell-x')) s('.instance-engine-target-cell-x').value = portal.targetCellX || 0;
        if (s('.instance-engine-target-cell-y')) s('.instance-engine-target-cell-y').value = portal.targetCellY || 0;
      };
    });
  }

  static async render(options = {}) {
    const { appStore } = options;
    const role = appStore?.Data?.user?.main?.model?.user?.role || 'guest';
    const canMutate = commonModeratorGuard(role);
    const idCode = 'instance-engine-input-code';
    const idName = 'instance-engine-input-name';
    const idDescription = 'instance-engine-input-description';
    const idTags = 'instance-engine-input-tags';
    const idStatus = 'instance-engine-input-status';
    const idThumbnail = 'instance-engine-input-thumbnail';
    const idMapCodesDropdown = 'instance-engine-map-codes-dropdown';
    const managementId = 'modal-cyberia-instance-engine';
    const portalListId = 'instance-engine-portal-list';
    const idSourceMapCode = 'instance-engine-source-map-code';
    const idSourceCellX = 'instance-engine-source-cell-x';
    const idSourceCellY = 'instance-engine-source-cell-y';
    const idTargetMapCode = 'instance-engine-target-map-code';
    const idTargetCellX = 'instance-engine-target-cell-x';
    const idTargetCellY = 'instance-engine-target-cell-y';
    const idFilterSource = 'instance-engine-filter-source';
    const idFilterTarget = 'instance-engine-filter-target';
    const idSpawnMapCode = 'instance-engine-spawn-map-code';
    const idSpawnCellX = 'instance-engine-spawn-cell-x';
    const idSpawnCellY = 'instance-engine-spawn-cell-y';
    const idSpawnRandom = 'instance-engine-spawn-random';
    const idAoiRadius = 'instance-engine-aoi-radius';
    const idEconomy = 'instance-engine-economy';

    InstanceEngineCyberia.currentInstanceId = null;
    InstanceEngineCyberia.currentInstanceCode = null;
    InstanceEngineCyberia.currentThumbnailId = null;
    InstanceEngineCyberia.thumbnailDirty = false;
    InstanceEngineCyberia.portals = [];
    InstanceEngineCyberia.draft = null;

    const getInstancePayload = () => {
      const tagsRaw = s(`.${idTags}`)?.value || '';
      const tags = tagsRaw
        .split(',')
        .map((t) => t.trim())
        .filter((t) => t);
      const cyberiaMapCodes = DropDown.Tokens[idMapCodesDropdown]?.value
        ? [...DropDown.Tokens[idMapCodesDropdown].value]
        : [];
      const payload = {
        code: s(`.${idCode}`)?.value || '',
        name: s(`.${idName}`)?.value || '',
        description: s(`.${idDescription}`)?.value || '',
        tags,
        status: DropDown.Tokens[idStatus]?.value || 'unlisted',
        cyberiaMapCodes,
        portals: InstanceEngineCyberia.portals,
        mapLayout: InstanceEngineCyberia.mapLayout.filter((cell) => cyberiaMapCodes.includes(cell.mapCode)),
        playerSpawn: {
          sourceMapCode: s(`.${idSpawnMapCode}`)?.value?.trim() || '',
          sourceCellX: parseInt(s(`.${idSpawnCellX}`)?.value) || 0,
          sourceCellY: parseInt(s(`.${idSpawnCellY}`)?.value) || 0,
          random: !!s(`.${idSpawnRandom}`)?.checked,
        },
      };
      if (InstanceEngineCyberia.currentThumbnailId) payload.thumbnail = InstanceEngineCyberia.currentThumbnailId;
      return payload;
    };

    // The AOI radius and the economy live on the linked CyberiaInstanceConf (auto-upserted on
    // instance save). Fetch / update it by instanceCode so the engine can edit them alongside
    // instance identity without touching the rest of the conf.
    const fetchConfByCode = async (instanceCode) => {
      if (!instanceCode) return null;
      const res = await CyberiaInstanceConfService.get({
        filterModel: { instanceCode: { filterType: 'text', type: 'equals', filter: instanceCode } },
      });
      return res?.data?.data?.[0] || null;
    };

    /** Writes the AOI radius and the economy the form holds; the server refuses an economy that splits a wallet. */
    const persistConf = async (instanceCode) => {
      const body = {};
      const aoiRadius = parseFloat(s(`.${idAoiRadius}`)?.value ?? '');
      if (Number.isFinite(aoiRadius)) body.aoiRadius = aoiRadius;
      const economyCode = s(`.${idEconomy}`)?.value;
      if (economyCode) body.economyCode = economyCode;
      const conf = await fetchConfByCode(instanceCode);
      if (!conf?._id || Object.keys(body).length === 0) return null;
      const result = await CyberiaInstanceConfService.put({ id: conf._id, body });
      if (result?.status !== 'success') {
        NotificationManager.Push({ html: result?.message || 'Could not save the instance settings.', status: 'error' });
        if (s(`.${idEconomy}`)) s(`.${idEconomy}`).value = conf.economyCode || '';
      }
      return result;
    };

    /** The economies a world may run: the active ones, and the one its conf names. */
    const renderEconomyOptions = async (selected) => {
      const select = s(`.${idEconomy}`);
      if (!select) return;
      const result = await CyberiaEconomyService.get({ limit: 50, sort: 'code', order: 'asc' });
      const economies = result?.status === 'success' ? result.data.data : [];
      const codes = economies.filter(({ status }) => status !== 'retired').map(({ code }) => code);
      if (selected && !codes.includes(selected)) codes.push(selected);
      select.innerHTML = codes
        .map(
          (code) =>
            html`<option value="${escapeHtml(code)}" ${code === selected ? 'selected' : ''}>
              ${escapeHtml(code)}
            </option>`,
        )
        .join('');
    };

    /** Uploads the thumbnail the form holds when it is new. Answers the failed upload, or null. */
    const uploadThumbnail = async (notify) => {
      const thumbnailInput = s(`.${idThumbnail}`);
      if (
        InstanceEngineCyberia.thumbnailDirty &&
        thumbnailInput &&
        thumbnailInput.files &&
        thumbnailInput.files.length > 0
      ) {
        const formData = new FormData();
        formData.append('file', thumbnailInput.files[0]);
        const uploadResult = await FileService.post({ body: formData });
        if (uploadResult.status === 'success' && uploadResult.data && uploadResult.data.length > 0) {
          InstanceEngineCyberia.currentThumbnailId = uploadResult.data[0]._id;
          InstanceEngineCyberia.thumbnailDirty = false;
        } else {
          if (notify) {
            NotificationManager.Push({
              html: uploadResult.message || 'Failed to upload thumbnail',
              status: 'error',
            });
          }
          return uploadResult;
        }
      }
      return null;
    };

    const persistInstance = async ({ notify = true } = {}) => {
      const failed = await uploadThumbnail(notify);
      if (failed) return failed;

      const body = getInstancePayload();
      const isUpdate = !!InstanceEngineCyberia.currentInstanceId;
      let result;
      if (isUpdate) {
        body.revision = InstanceEngineCyberia.currentRevision;
        result = await CyberiaInstanceService.put({ id: InstanceEngineCyberia.currentInstanceId, body });
      } else {
        result = await CyberiaInstanceService.post({ body });
      }
      if (notify) EditorCrud.notify(result, isUpdate ? 'success-update-item' : 'success-create-item');
      if (result.status === 'success') {
        if (result.data?._id) InstanceEngineCyberia.currentInstanceId = result.data._id;
        InstanceEngineCyberia.currentRevision = result.data?.revision ?? InstanceEngineCyberia.currentRevision;
        if (s(`.${idCode}`)) s(`.${idCode}`).disabled = true;
        // A newly saved instance becomes the one the URL points at.
        InstanceEngineCyberia.currentInstanceCode = body.code || null;
        InstanceEngineCyberia.renderWorldPreview();
        InstanceEngineCyberia.crud?.refresh();
        setQueryParams({ instanceCode: body.code || null }, { replace: true });
        // The conf is auto-upserted on instance save; persist the AOI radius and the economy onto
        // it now that we know the instance code resolves to a conf document.
        await persistConf(body.code);
        await DefaultManagement.loadTable(managementId, { force: true, reload: true });
      }
      return result;
    };

    const saveInstance = async () => {
      if (InstanceEngineCyberia.draft) return await saveToDraft();
      await persistInstance({ notify: true });
    };
    InstanceEngineCyberia.spawnOfForm = () => getInstancePayload().playerSpawn;

    /** The form as a draft takes it: the instance fields and the conf fields it edits. */
    const draftOfForm = () => {
      const { code, ...document } = getInstancePayload();
      const aoiRadius = parseFloat(s(`.${idAoiRadius}`)?.value ?? '');
      return {
        code,
        document,
        conf: {
          ...(Number.isFinite(aoiRadius) && { aoiRadius }),
          ...(s(`.${idEconomy}`)?.value && { economyCode: s(`.${idEconomy}`).value }),
        },
      };
    };
    const formKey = () => JSON.stringify(draftOfForm());
    const unsaved = () =>
      Boolean(InstanceEngineCyberia.draft) &&
      (InstanceEngineCyberia.thumbnailDirty || InstanceEngineCyberia.draft.loaded !== formKey());

    /** Saves the form to its draft, never to the stored instance, and goes back to the owner of the draft. */
    const saveToDraft = async () => {
      const { draft } = InstanceEngineCyberia;
      const failed = await uploadThumbnail(true);
      if (failed) return;
      const { code, document, conf } = draftOfForm();
      if (!code) return NotificationManager.Push({ html: 'Name the instance code first.', status: 'error' });
      const result = await draft.save({
        id: draft.id,
        kind: 'instances',
        code,
        view: draft.view,
        body: { document, conf },
      });
      if (result.status !== 'success')
        return NotificationManager.Push({
          html: escapeHtml(result.code === 409 ? `Conflict detected. ${result.message}` : result.message),
          status: result.code === 409 ? 'warning' : 'error',
        });
      NotificationManager.Push({
        html: `Saved ${escapeHtml(code)} to the ${escapeHtml(draft.holder)}. The stored instance does not change.`,
        status: 'success',
      });
      draft.loaded = formKey();
      returnToDraft();
    };

    // The maps of the instance, as the map codes dropdown shows them.
    const setMapCodes = (mapCodes) => {
      const token = DropDown.Tokens[idMapCodesDropdown];
      if (!token) return;
      token.oncheckvalues = {};
      for (const code of mapCodes) {
        const key = code.trim().replaceAll(' ', '-');
        token.oncheckvalues[key] = { data: code, display: code, value: code };
      }
      token.value = mapCodes;
      if (s(`.${idMapCodesDropdown}`)) s(`.${idMapCodesDropdown}`).value = mapCodes;
      if (s(`.dropdown-current-${idMapCodesDropdown}`)) token._renderSelectedBadges?.();
    };

    // The maps a source adds: each in the instance already, added, or skipped because this host
    // does not store it. Adding is a change of the form; a save keeps it.
    const previewMapImport = (title, maps) => {
      const current = DropDown.Tokens[idMapCodesDropdown]?.value ?? [];
      const rows = maps.map((map) => ({
        ...map,
        status: current.includes(map.code)
          ? 'In the instance'
          : map.stored
            ? 'Adds'
            : 'Not stored here: import its content first',
      }));
      const adds = rows.filter(({ status }) => status === 'Adds').map(({ code }) => code);
      const panel = s('.instance-engine-map-import');
      panel.innerHTML = html`<div class="in" style="margin-top:8px;font-weight:bold;">${title}</div>
        <ul style="margin:4px 0;padding-left:18px;font-size:13px;">
          ${rows
            .map(
              ({ code, name, status }) =>
                html`<li>
                  ${name ? `${name} · ` : ''}<code>${code}</code> —
                  <span style="opacity:${status === 'Adds' ? 1 : 0.7}">${status}</span>
                </li>`,
            )
            .join('')}
        </ul>
        <div class="in" style="display:flex;gap:6px;flex-wrap:wrap;">
          <button type="button" class="btn-instance-engine-map-import-apply" ${adds.length === 0 ? 'disabled' : ''}>
            <i class="fa-solid fa-plus"></i> Add ${adds.length} maps
          </button>
          <button type="button" class="btn-instance-engine-map-import-close">
            <i class="fa-solid fa-xmark"></i> Close
          </button>
        </div>`;
      panel.querySelector('.btn-instance-engine-map-import-apply').onclick = () => {
        setMapCodes([...current, ...adds]);
        panel.innerHTML = '';
        InstanceEngineCyberia.renderLayout();
        InstanceEngineCyberia.checkTopology();
        NotificationManager.Push({
          html: `${adds.length} maps added. Save the instance to keep them.`,
          status: 'success',
        });
      };
      panel.querySelector('.btn-instance-engine-map-import-close').onclick = () => (panel.innerHTML = '');
    };

    const readMapSources = async () => {
      const result = await CyberiaInstanceService.getMapSources();
      if (result.status !== 'success') {
        NotificationManager.Push({ html: result.message, status: 'error' });
        return null;
      }
      const sagas = s('.instance-engine-saga');
      if (sagas && sagas.options.length === 0)
        sagas.innerHTML = result.data.sagas
          .map(({ code, name }) => html`<option value="${code}">${name || code}</option>`)
          .join('');
      return result.data;
    };

    const loadInstance = async (instanceData) => {
      InstanceEngineCyberia.currentInstanceId = instanceData._id || null;
      InstanceEngineCyberia.currentInstanceCode = instanceData.code || null;
      InstanceEngineCyberia.currentRevision = instanceData.revision ?? 1;
      InstanceEngineCyberia.crud?.refresh();
      setQueryParams({ instanceCode: instanceData.code || null }, { replace: true });
      if (s(`.${idCode}`)) {
        s(`.${idCode}`).value = instanceData.code || '';
        s(`.${idCode}`).disabled = !!instanceData._id;
      }
      if (s(`.${idName}`)) s(`.${idName}`).value = instanceData.name || '';
      if (s(`.${idDescription}`)) s(`.${idDescription}`).value = instanceData.description || '';
      if (s(`.${idTags}`)) s(`.${idTags}`).value = (instanceData.tags || []).join(', ');
      const statusValue = instanceData.status || 'unlisted';
      if (DropDown.Tokens[idStatus]) {
        const statusIndex = statusOptions.findIndex((opt) => opt.value === statusValue);
        if (statusIndex > -1) s(`.dropdown-option-${idStatus}-${statusIndex}`).click();
      }

      // Thumbnail
      InstanceEngineCyberia.currentThumbnailId = instanceData.thumbnail || null;
      const thumbnailPreview = s(`.instance-engine-thumbnail-preview`);
      if (InstanceEngineCyberia.currentThumbnailId) {
        const thumbId =
          typeof InstanceEngineCyberia.currentThumbnailId === 'object'
            ? InstanceEngineCyberia.currentThumbnailId._id
            : InstanceEngineCyberia.currentThumbnailId;

        // Set preview image
        if (thumbnailPreview) {
          thumbnailPreview.innerHTML = html`<img
            src="${getApiBaseUrl({ id: thumbId, endpoint: 'file/blob' })}"
            style="max-width:120px;max-height:120px;border:1px solid #555;"
            onerror="this.style.display='none';"
          />`;
        }

        // Populate InputFile with the actual file from server
        if (s(`.${idThumbnail}`)) {
          const fileData = await getFileFromBlobEndpoint({ _id: thumbId, mimetype: 'image/png' });
          if (fileData) {
            const dataTransfer = new DataTransfer();
            dataTransfer.items.add(fileData);
            s(`.${idThumbnail}`).files = dataTransfer.files;
            s(`.${idThumbnail}`).onchange({ target: s(`.${idThumbnail}`) });
          }
        }
        InstanceEngineCyberia.thumbnailDirty = false;
      } else {
        if (thumbnailPreview) thumbnailPreview.innerHTML = '';
        if (s(`.${idThumbnail}`)) {
          s(`.${idThumbnail}`).value = '';
          s(`.${idThumbnail}`).onchange({ target: s(`.${idThumbnail}`) });
        }
      }

      // Creator display
      const creatorDisplay = s(`.instance-engine-creator-display`);
      if (creatorDisplay) {
        if (instanceData.creator) {
          const creatorUsername =
            typeof instanceData.creator === 'object'
              ? instanceData.creator.username || instanceData.creator._id
              : instanceData.creator;
          creatorDisplay.innerHTML = html`<span style="font-family:monospace;font-size:12px;"
            >${creatorUsername}</span
          >`;
        } else {
          creatorDisplay.innerHTML = html`<span style="color:#888;font-size:12px;">—</span>`;
        }
      }

      setMapCodes(instanceData.cyberiaMapCodes || []);

      InstanceEngineCyberia.mapLayout = (instanceData.mapLayout || []).map(({ mapCode, x, y }) => ({ mapCode, x, y }));

      // Load portals
      InstanceEngineCyberia.portals = (instanceData.portals || []).map((p) => ({
        sourceMapCode: p.sourceMapCode || '',
        sourceCellX: p.sourceCellX || 0,
        sourceCellY: p.sourceCellY || 0,
        targetMapCode: p.targetMapCode || '',
        targetCellX: p.targetCellX || 0,
        targetCellY: p.targetCellY || 0,
        portalMode: p.portalMode || 'inter-portal',
      }));
      InstanceEngineCyberia.renderPortalList(portalListId);
      InstanceEngineCyberia.loadCards(instanceData.cyberiaMapCodes || []);

      // Player spawn (instance-level).
      const spawn = instanceData.playerSpawn || {};
      if (s(`.${idSpawnMapCode}`)) s(`.${idSpawnMapCode}`).value = spawn.sourceMapCode || '';
      if (s(`.${idSpawnCellX}`)) s(`.${idSpawnCellX}`).value = spawn.sourceCellX ?? 0;
      if (s(`.${idSpawnCellY}`)) s(`.${idSpawnCellY}`).value = spawn.sourceCellY ?? 0;
      if (s(`.${idSpawnRandom}`)) s(`.${idSpawnRandom}`).checked = !!spawn.random;

      // AOI radius and economy (live on the linked conf, fetched by instance code).
      const conf = await fetchConfByCode(instanceData.code);
      if (s(`.${idAoiRadius}`)) s(`.${idAoiRadius}`).value = conf?.aoiRadius ?? '';
      await renderEconomyOptions(conf?.economyCode ?? '');
    };

    const newInstance = () => {
      InstanceEngineCyberia.currentInstanceId = null;
      InstanceEngineCyberia.currentInstanceCode = null;
      InstanceEngineCyberia.currentRevision = 1;
      InstanceEngineCyberia.mapLayout = [];
      InstanceEngineCyberia.mapCards = new Map();
      if (s(`.${idCode}`)) s(`.${idCode}`).disabled = false;
      InstanceEngineCyberia.crud?.refresh();
      setQueryParams({ instanceCode: null }, { replace: true });
      InstanceEngineCyberia.currentThumbnailId = null;
      InstanceEngineCyberia.thumbnailDirty = false;
      if (s(`.${idCode}`)) s(`.${idCode}`).value = '';
      if (s(`.${idName}`)) s(`.${idName}`).value = '';
      if (s(`.${idDescription}`)) s(`.${idDescription}`).value = '';
      if (s(`.${idTags}`)) s(`.${idTags}`).value = '';
      if (DropDown.Tokens[idStatus]) {
        const resetIndex = statusOptions.findIndex((opt) => opt.value === 'unlisted');
        if (resetIndex > -1) s(`.dropdown-option-${idStatus}-${resetIndex}`).click();
      }
      const thumbnailPreview = s(`.instance-engine-thumbnail-preview`);
      if (thumbnailPreview) thumbnailPreview.innerHTML = '';
      if (s(`.${idThumbnail}`)) {
        s(`.${idThumbnail}`).value = '';
        s(`.${idThumbnail}`).onchange({ target: s(`.${idThumbnail}`) });
      }
      const creatorDisplay = s(`.instance-engine-creator-display`);
      if (creatorDisplay) creatorDisplay.innerHTML = '<span style="color:#888;font-size:12px;">—</span>';
      if (DropDown.Tokens[idMapCodesDropdown]) {
        DropDown.Tokens[idMapCodesDropdown].oncheckvalues = {};
        DropDown.Tokens[idMapCodesDropdown].value = [];
        htmls(`.dropdown-current-${idMapCodesDropdown}`, '');
        htmls(`.${idMapCodesDropdown}-render-container`, '');
      }
      InstanceEngineCyberia.portals = [];
      InstanceEngineCyberia.renderPortalList(portalListId);
      InstanceEngineCyberia.renderLayout();
      if (s(`.${idSpawnMapCode}`)) s(`.${idSpawnMapCode}`).value = '';
      if (s(`.${idSpawnCellX}`)) s(`.${idSpawnCellX}`).value = 0;
      if (s(`.${idSpawnCellY}`)) s(`.${idSpawnCellY}`).value = 0;
      if (s(`.${idSpawnRandom}`)) s(`.${idSpawnRandom}`).checked = false;
      if (s(`.${idAoiRadius}`)) s(`.${idAoiRadius}`).value = '';
      void renderEconomyOptions('');
    };

    const resetInstance = async () => {
      const { status, data, message } = await CyberiaInstanceService.get({
        id: InstanceEngineCyberia.currentInstanceId,
      });
      if (status === 'success' && data) await loadInstance(data);
      else NotificationManager.Push({ html: message, status: 'error' });
    };

    // ?instanceCode=<code> loads that instance into the form on arrival.
    const loadInstanceByCode = async (code) => {
      if (!code || code === InstanceEngineCyberia.currentInstanceCode) return;
      const { status, data } = await CyberiaInstanceService.get({ id: code });
      if (status !== 'success' || !data?._id) {
        NotificationManager.Push({ html: `No instance answers to the code "${code}"`, status: 'error' });
        return;
      }
      await loadInstance(data);
      NotificationManager.Push({ html: `Instance "${data.name || data.code}" loaded`, status: 'success' });
    };

    // ?population=<id> or ?saga=<id> opens the form in a draft context (StudioDraftCyberia) on the instance
    // ?instanceCode= as the draft holds it, else on a new instance, with the map ?mapCode= among its maps. A
    // save writes the draft and returns to its owner; the stored instance changes at the publication.
    const enterDraft = async (queryParams, { force = false } = {}) => {
      const context = StudioDraftCyberia.fromQuery(queryParams);
      const { instanceCode = '', mapCode = '' } = queryParams;
      const key = JSON.stringify([context.kind, context.id, instanceCode, mapCode]);
      if (!force && InstanceEngineCyberia.draftKey === key) return;
      InstanceEngineCyberia.draftKey = key;
      const request = ++InstanceEngineCyberia.draftLoad;
      const [head, read] = await Promise.all([
        context.head({ id: context.id }),
        instanceCode ? context.read({ id: context.id, kind: 'instances', code: instanceCode }) : null,
      ]);
      if (request !== InstanceEngineCyberia.draftLoad) return;
      const failure = [head, read].find((result) => result && result.status !== 'success');
      if (failure) return NotificationManager.Push({ html: escapeHtml(failure.message), status: 'error' });
      const view = read?.data ?? null;
      InstanceEngineCyberia.draft = {
        ...context,
        instanceCode,
        mapCode,
        head: head.data,
        view,
        revision: await context.revision({ id: context.id, view }),
        loaded: null,
      };
      InstanceEngineCyberia.mapCards = new Map();
      if (view) await loadInstance({ code: view.code, ...view.document, revision: view.revision ?? 1 });
      else if (InstanceEngineCyberia.currentInstanceCode) newInstance();
      InstanceEngineCyberia.currentInstanceId = null;
      if (s(`.${idCode}`)) s(`.${idCode}`).disabled = Boolean(view);
      if (view) {
        if (s(`.${idAoiRadius}`)) s(`.${idAoiRadius}`).value = view.conf.aoiRadius ?? '';
        await renderEconomyOptions(view.conf.economyCode ?? '');
      }
      InstanceEngineCyberia.draft.loaded = formKey();
      const mapCodes = DropDown.Tokens[idMapCodesDropdown]?.value ?? [];
      if (mapCode && !mapCodes.includes(mapCode)) setMapCodes([...mapCodes, mapCode]);
      InstanceEngineCyberia.loadCards(DropDown.Tokens[idMapCodesDropdown]?.value ?? []);
      InstanceEngineCyberia.crud?.refresh();
      paintDraft();
    };

    /** Back to the owner of the draft. Unsaved changes go once the moderator confirms; the saved draft stays. */
    const returnToDraft = async (step) => {
      const { draft } = InstanceEngineCyberia;
      if (unsaved()) {
        const answer = await Modal.RenderConfirm({
          id: 'instance-engine-leave-confirm',
          html: async () =>
            html`<div class="in section-mp">
              ${escapeHtml(StudioDraftCyberia.words(draft, { noun: 'instance' }).leave)}
            </div>`,
          confirmLabel: 'Leave without saving',
          danger: true,
        });
        if (answer.status !== 'confirm') return;
      }
      InstanceEngineCyberia.draft = null;
      InstanceEngineCyberia.draftKey = null;
      InstanceEngineCyberia.crud?.refresh();
      paintDraft();
      setQueryParams({ ...StudioDraftCyberia.PARAMS, mapCode: null, instanceCode: null }, { replace: true });
      draft.back({ id: draft.id, step });
    };

    /** Moves the saved draft onto the revision the stored instance is at now; a field both changed asks first. */
    const rebaseDraft = async () => {
      const { draft } = InstanceEngineCyberia;
      const rebase = (body) => draft.rebase({ id: draft.id, kind: 'instances', code: draft.view.code, body });
      let result = await rebase({});
      if (result.code === 409) {
        const answer = await Modal.RenderConfirm({
          id: 'instance-engine-rebase-confirm',
          html: async () => html`<div class="in section-mp">${escapeHtml(result.message)}</div>`,
          confirmLabel: 'Keep the draft values',
        });
        if (answer.status !== 'confirm') return;
        result = await rebase({ prefer: 'draft' });
      }
      if (result.status !== 'success')
        return NotificationManager.Push({ html: escapeHtml(result.message), status: 'error' });
      await enterDraft(getQueryParams(), { force: true });
    };

    const paintDraft = () => {
      const { draft } = InstanceEngineCyberia;
      const view = draft?.view;
      const words = draft && StudioDraftCyberia.words(draft, { noun: 'instance', mapCode: draft.mapCode });
      const stale = view?.state === 'draft' && view.revision !== view.baseRevision;
      const state = !view
        ? 'New instance · not saved'
        : view.locked
          ? `Read only · ${view.locked}`
          : view.state === 'persisted'
            ? `Persisted · revision ${view.revision}`
            : view.state === 'new'
              ? `${words.saved} · new instance`
              : stale
                ? `${words.saved} · the stored instance moved to revision ${view.revision}`
                : `${words.saved} · starts from revision ${view.baseRevision}`;
      StudioCyberia.paintContext(
        s('.instance-engine-draft'),
        draft && {
          label: words.label,
          state: {
            text: unsaved() ? `${state} · Unsaved changes` : state,
            tone: view?.locked || stale || unsaved() ? 'warn' : view && view.state !== 'persisted' ? 'good' : undefined,
          },
          note: words.note,
          actions:
            stale && draft.rebase
              ? [{ label: `Rebase on revision ${view.revision}`, icon: 'fa-solid fa-code-merge', run: rebaseDraft }]
              : [],
          back: () => returnToDraft(),
        },
      );
      // A context that edits the topology alone keeps the identity and the conf of the instance as they are.
      const locked = Boolean(draft?.fields('instances'));
      for (const section of document.querySelectorAll('.instance-engine-identity, .instance-engine-conf-fields')) {
        section.inert = locked;
        section.setAttribute('aria-disabled', String(locked));
      }
      for (const note of document.querySelectorAll('.instance-engine-topology-only')) note.hidden = !locked;
      for (const section of document.querySelectorAll('.instance-engine-runtime-standalone'))
        section.hidden = Boolean(draft);
      if (s('.instance-engine-runtime-population'))
        s('.instance-engine-runtime-population').hidden = draft?.kind !== 'population';
    };
    InstanceEngineCyberia.onFormChange = () =>
      InstanceEngineCyberia.draft && InstanceEngineCyberia.draft.loaded !== null && paintDraft();

    listenQueryParamsChange({
      id: 'cyberia-instance-engine-query-listener',
      event: async (queryParams) => {
        if (!s(`.${idCode}`) || !isCurrentRoute(ROUTE)) return;
        if (StudioDraftCyberia.fromQuery(queryParams)) return await enterDraft(queryParams);
        if (InstanceEngineCyberia.draft) {
          InstanceEngineCyberia.draft = null;
          InstanceEngineCyberia.draftKey = null;
          paintDraft();
        }
        const code = queryParams.instanceCode || null;
        if (code) await loadInstanceByCode(code);
        else if (InstanceEngineCyberia.currentInstanceCode) newInstance();
      },
    });

    setTimeout(async () => {
      EditorLayout.pin(s('.instance-engine-container'), 'instance-engine-stage');
      Tabs.bind(s('.instance-engine-tabs'), {
        onChange: (tab) => {
          if (tab !== 'layout') return;
          InstanceEngineCyberia.renderLayout();
          InstanceEngineCyberia.layoutGraph?.fit();
        },
      });
      InstanceEngineCyberia.layoutGraph = GraphLayoutCyberia.bind(s('.instance-engine-layout'), {
        editable: () => canMutate,
        onMove: (mapCode, x, y) => {
          InstanceEngineCyberia.mapLayout = [
            ...InstanceEngineCyberia.mapLayout.filter((cell) => cell.mapCode !== mapCode),
            { mapCode, x, y },
          ];
          InstanceEngineCyberia.renderLayout();
        },
      });
      InstanceEngineCyberia.crud = EditorCrud.bind(s('.instance-engine-crud'), () => ({
        subject: 'instance',
        id: InstanceEngineCyberia.currentInstanceId ?? InstanceEngineCyberia.draft?.view?.code ?? null,
        name: InstanceEngineCyberia.currentInstanceCode,
        ...(!InstanceEngineCyberia.draft && {
          new: () => {
            newInstance();
            Tabs.select(s('.instance-engine-tabs'), 'instance');
          },
        }),
        reset: () => (InstanceEngineCyberia.draft ? enterDraft(getQueryParams(), { force: true }) : resetInstance()),
        ...(canMutate && { save: saveInstance }),
        ...(InstanceEngineCyberia.draft && {
          labels: (({ save, reset }) => ({ save, reset }))(
            StudioDraftCyberia.words(InstanceEngineCyberia.draft, { noun: 'instance' }),
          ),
        }),
      }));
      const container = s('.instance-engine-container');
      for (const event of ['input', 'change'])
        container?.addEventListener(event, () => InstanceEngineCyberia.onFormChange?.());
      if (StudioDraftCyberia.fromQuery(getQueryParams())) await enterDraft(getQueryParams());
      else await loadInstanceByCode(getQueryParams().instanceCode);
      if (!InstanceEngineCyberia.currentInstanceCode) await renderEconomyOptions('');
      if (s('.btn-instance-engine-open-economy'))
        s('.btn-instance-engine-open-economy').onclick = () =>
          StudioCyberia.open('cyberia-economy-engine', { economyCode: s(`.${idEconomy}`)?.value || null });

      if (s(`.btn-instance-engine-toggle-thumbnail`))
        s(`.btn-instance-engine-toggle-thumbnail`).onclick = () => {
          const body = s(`.instance-engine-thumbnail-body`);
          const caret = s(`.instance-engine-thumbnail-caret`);
          if (body) body.classList.toggle('hide');
          if (caret) {
            caret.classList.toggle('fa-caret-right');
            caret.classList.toggle('fa-caret-down');
          }
        };

      // Hot reload — trigger a world rebuild on a running cyberia-server.
      if (s(`.btn-instance-engine-toggle-hot-reload`))
        s(`.btn-instance-engine-toggle-hot-reload`).onclick = () => {
          const body = s(`.instance-engine-hot-reload-body`);
          const caret = s(`.instance-engine-hot-reload-caret`);
          if (body) body.classList.toggle('hide');
          if (caret) {
            caret.classList.toggle('fa-caret-right');
            caret.classList.toggle('fa-caret-down');
          }
        };

      const triggerHotReload = async (mode) => {
        const buttons = [s(`.btn-instance-engine-hot-reload`), s(`.btn-instance-engine-hot-reload-incremental`)];
        const statusSelector = `.instance-engine-hot-reload-status`;
        // The registry finds the servers of a saved instance only.
        const persistResult = await persistInstance({ notify: false });
        if (!persistResult || persistResult.status !== 'success' || !InstanceEngineCyberia.currentInstanceId) {
          NotificationManager.Push({
            html: persistResult?.message || Translate.instance('save-instance-first') || 'Save the instance first.',
            status: persistResult?.status === 'error' ? 'error' : 'warning',
          });
          return;
        }

        for (const btn of buttons) if (btn) btn.disabled = true;
        if (s(statusSelector))
          htmls(statusSelector, html`<span style="color:#888;">Triggering ${mode} hot reload…</span>`);
        try {
          const result = await CyberiaInstanceService.hotReload({
            id: InstanceEngineCyberia.currentInstanceId,
            body: { mode },
          });
          if (result.status === 'error') {
            NotificationManager.Push({ html: result.message, status: 'error' });
            if (s(statusSelector)) htmls(statusSelector, html`<span style="color:#d66;">${result.message}</span>`);
            return;
          }
          const { endpoints = [] } = result.data || {};
          const failed = endpoints.filter((endpoint) => endpoint.error);
          NotificationManager.Push({
            html: `Hot reload reached ${endpoints.length - failed.length} of ${endpoints.length} server endpoint(s)`,
            status: failed.length ? 'warning' : 'success',
          });
          if (s(statusSelector))
            htmls(
              statusSelector,
              endpoints
                .map((endpoint) =>
                  endpoint.error
                    ? html`<div style="color:#d66;">${escapeHtml(endpoint.url)} · ${escapeHtml(endpoint.error)}</div>`
                    : html`<div style="color:#6b6;">
                        ${escapeHtml(endpoint.url)} · via <b>${endpoint.transport}</b> · ${escapeHtml(endpoint.message)}
                      </div>`,
                )
                .join(''),
            );
        } catch (error) {
          NotificationManager.Push({ html: error.message, status: 'error' });
          if (s(statusSelector)) htmls(statusSelector, html`<span style="color:#d66;">${error.message}</span>`);
        } finally {
          for (const btn of buttons) if (btn) btn.disabled = false;
        }
      };

      // Syncs against what is on screen: the instance is persisted first so the conf and the map
      // selection agree, then the server rewrites the placed entities by the defaults they resolve to.
      if (s(`.btn-instance-engine-sync-entities`))
        s(`.btn-instance-engine-sync-entities`).onclick = async () => {
          const btn = s(`.btn-instance-engine-sync-entities`);
          const status = s(`.instance-engine-sync-entities-status`);
          const code = s(`.${idCode}`)?.value?.trim();
          if (!code) {
            NotificationManager.Push({ html: 'Instance code is required to sync.', status: 'error' });
            return;
          }
          if (btn) btn.disabled = true;
          if (status) htmls(`.instance-engine-sync-entities-status`, 'Syncing…');
          try {
            const persisted = await persistInstance({ notify: false });
            if (persisted?.status !== 'success') {
              NotificationManager.Push({ html: persisted?.message || 'Could not save the instance.', status: 'error' });
              if (status) htmls(`.instance-engine-sync-entities-status`, '');
              return;
            }
            const mapCodes = DropDown.Tokens[idMapCodesDropdown]?.value
              ? [...DropDown.Tokens[idMapCodesDropdown].value]
              : [];
            const result = await CyberiaEntityTypeDefaultService.syncInstance({
              instanceCode: code,
              body: { mapCodes },
            });
            if (result.status === 'error') {
              NotificationManager.Push({ html: result.message, status: 'error' });
              if (status) htmls(`.instance-engine-sync-entities-status`, '');
              return;
            }
            const {
              dropped = [],
              entityDefaults = [],
              skills = [],
              entitiesUpdated = [],
              duplicates = [],
            } = result.data || {};
            const placedRewritten = entitiesUpdated.reduce((sum, { entities }) => sum + entities, 0);
            if (status) {
              htmls(
                `.instance-engine-sync-entities-status`,
                html`${entityDefaults.length} instance row${1 === entityDefaults.length ? '' : 's'}${dropped.length
                  ? ` · dropped ${dropped.length}`
                  : ''}${skills.length
                  ? ` · ${skills.length} skill${1 === skills.length ? '' : 's'}`
                  : ''}${placedRewritten
                  ? ` · placed ${placedRewritten}`
                  : ''}${duplicates.length
                  ? html`<div style="margin-top:3px;color:#c90;">
                      ${duplicates.length} instance row${1 === duplicates.length ? '' : 's'} answer for a build another
                      row of this instance already covers — which one applies depends on list order. Unlink or delete
                      the redundant record in the Entity engine.
                    </div>`
                  : ''}`,
              );
            }
            NotificationManager.Push({
              html: `Entity type defaults synced — ${entityDefaults.length} instance rows`,
              status: 'success',
            });
          } finally {
            if (btn) btn.disabled = false;
          }
        };

      if (s(`.btn-instance-engine-hot-reload`))
        s(`.btn-instance-engine-hot-reload`).onclick = () => triggerHotReload('full');
      if (s(`.btn-instance-engine-hot-reload-incremental`))
        s(`.btn-instance-engine-hot-reload-incremental`).onclick = () => triggerHotReload('incremental');

      if (s('.btn-instance-engine-foundation-maps'))
        s('.btn-instance-engine-foundation-maps').onclick = async () => {
          const sources = await readMapSources();
          if (sources) previewMapImport('The maps of the Foundation', sources.foundation);
        };
      if (s('.btn-instance-engine-saga-maps'))
        s('.btn-instance-engine-saga-maps').onclick = async () => {
          const sources = await readMapSources();
          const saga = sources?.sagas.find(({ code }) => code === s('.instance-engine-saga').value);
          if (saga) previewMapImport(`The maps of ${saga.name || saga.code}`, saga.maps);
          else if (sources) NotificationManager.Push({ html: 'This host stores no saga.', status: 'warning' });
        };
      if (canMutate) void readMapSources();

      if (s(`.btn-instance-engine-arrange`))
        s(`.btn-instance-engine-arrange`).onclick = () => {
          InstanceEngineCyberia.mapLayout = [];
          InstanceEngineCyberia.renderLayout();
          InstanceEngineCyberia.layoutGraph?.fit();
        };

      if (s('.btn-instance-engine-population-defaults'))
        s('.btn-instance-engine-population-defaults').onclick = () => returnToDraft('defaults');
      if (s('.btn-instance-engine-population-publish'))
        s('.btn-instance-engine-population-publish').onclick = () => returnToDraft('publish');

      // Portal management
      if (s(`.btn-instance-engine-portal-connect`))
        s(`.btn-instance-engine-portal-connect`).onclick = async () => {
          const btn = s(`.btn-instance-engine-portal-connect`);
          if (btn) btn.disabled = true;
          try {
            const { draft } = InstanceEngineCyberia;
            if (!draft) {
              const persistResult = await persistInstance({ notify: false });
              if (!persistResult || persistResult.status !== 'success' || !InstanceEngineCyberia.currentInstanceId) {
                NotificationManager.Push({
                  html:
                    persistResult?.message || Translate.instance('save-instance-first') || 'Save the instance first.',
                  status: persistResult?.status === 'error' ? 'error' : 'warning',
                });
                return;
              }
            }
            const result = draft
              ? await draft.connect({
                  id: draft.id,
                  body: {
                    mapCodes: [...(DropDown.Tokens[idMapCodesDropdown]?.value ?? [])],
                    portals: InstanceEngineCyberia.portals,
                    playerSpawn: InstanceEngineCyberia.spawnOfForm?.(),
                  },
                })
              : await CyberiaInstanceService.portalConnect({ id: InstanceEngineCyberia.currentInstanceId });
            if (result.status === 'error') {
              NotificationManager.Push({ html: result.message, status: 'error' });
              return;
            }
            const { portals: generated, topology, message, unsatisfied = [] } = result.data || {};
            if (!generated || generated.length === 0) {
              NotificationManager.Push({
                html: message || 'No portals could be generated.',
                status: 'warning',
              });
              return;
            }
            // The answer is the whole portal list of the world: the form takes it.
            InstanceEngineCyberia.portals = generated.map((p) => ({
              sourceMapCode: p.sourceMapCode || '',
              sourceCellX: p.sourceCellX || 0,
              sourceCellY: p.sourceCellY || 0,
              targetMapCode: p.targetMapCode || '',
              targetCellX: p.targetCellX || 0,
              targetCellY: p.targetCellY || 0,
              portalMode: p.portalMode || 'inter-portal',
            }));
            InstanceEngineCyberia.renderPortalList(portalListId);
            const missed =
              unsatisfied.length > 0
                ? ` ${escapeHtml(unsatisfied.map(({ mapCode, reason }) => `${mapCode}: ${reason}`).join('; '))}.`
                : '';
            NotificationManager.Push({
              html:
                (draft
                  ? `${topology} — ${generated.length} portal(s) from the maps as ${draft.drafter} drafts them. ${escapeHtml(StudioDraftCyberia.words(draft, { noun: 'instance' }).save)} to keep them.`
                  : `${topology} — ${generated.length} portal(s) generated.`) + missed,
              status: missed ? 'warning' : 'success',
            });
          } catch (e) {
            NotificationManager.Push({ html: e.message, status: 'error' });
          } finally {
            if (btn) btn.disabled = false;
          }
        };

      if (s(`.btn-instance-engine-add-portal`))
        s(`.btn-instance-engine-add-portal`).onclick = () => {
          const portal = {
            sourceMapCode: s(`.${idSourceMapCode}`)?.value || '',
            sourceCellX: parseInt(s(`.${idSourceCellX}`)?.value) || 0,
            sourceCellY: parseInt(s(`.${idSourceCellY}`)?.value) || 0,
            targetMapCode: s(`.${idTargetMapCode}`)?.value || '',
            targetCellX: parseInt(s(`.${idTargetCellX}`)?.value) || 0,
            targetCellY: parseInt(s(`.${idTargetCellY}`)?.value) || 0,
            portalMode: 'inter-portal',
          };
          InstanceEngineCyberia.portals.push(portal);
          InstanceEngineCyberia.renderPortalList(portalListId);
        };

      if (s('.btn-instance-engine-toggle-portal-filter'))
        s('.btn-instance-engine-toggle-portal-filter').onclick = () => {
          const body = s('.instance-engine-portal-filter-body');
          const caret = s('.instance-engine-portal-filter-caret');
          if (body) body.classList.toggle('hide');
          if (caret) {
            caret.classList.toggle('fa-caret-right');
            caret.classList.toggle('fa-caret-down');
          }
        };

      let portalFilterTimeout = null;
      const applyPortalFilter = () => {
        clearTimeout(portalFilterTimeout);
        portalFilterTimeout = setTimeout(() => {
          InstanceEngineCyberia.renderPortalList(portalListId);
        }, 300);
      };
      [idFilterSource, idFilterTarget].forEach((cls) => {
        if (s(`.${cls}`)) s(`.${cls}`).addEventListener('input', applyPortalFilter);
      });

      if (s('.btn-instance-engine-clear-portal-filter'))
        s('.btn-instance-engine-clear-portal-filter').onclick = () => {
          [idFilterSource, idFilterTarget].forEach((cls) => {
            if (s(`.${cls}`)) s(`.${cls}`).value = '';
          });
          InstanceEngineCyberia.renderPortalList(portalListId);
        };
    });

    const statusOptions = [
      { value: 'unlisted', display: 'unlisted', data: 'unlisted', onClick: () => {} },
      { value: 'draft', display: 'draft', data: 'draft', onClick: () => {} },
      { value: 'published', display: 'published', data: 'published', onClick: () => {} },
      { value: 'archived', display: 'archived', data: 'archived', onClick: () => {} },
    ];

    const managementTableHtml = await CyberiaInstanceManagement.instance({
      idModal: managementId,
      loadInstanceCallback: async (instance) => {
        await loadInstance(instance);
        Tabs.select(s('.instance-engine-tabs'), 'instance');
      },
      appStore,
    });

    const dcFields = 'instance-engine-dc-fields';
    const dcMetaFields = 'instance-engine-dc-meta';
    const dcPortalSource = 'instance-engine-dc-portal-source';
    const dcPortalTarget = 'instance-engine-dc-portal-target';
    const dcPortalFilter = 'instance-engine-dc-portal-filter';
    const dcSpawn = 'instance-engine-dc-spawn';

    return html`<div class="in section-mp studio-editor instance-engine-container">
      <div class="in studio-context instance-engine-draft" role="status" aria-live="polite" hidden></div>
      ${EditorCrud.render({ id: 'instance-engine-crud', label: 'Instance' })}
      ${Tabs.render({
        id: 'instance-engine-tabs',
        label: 'Instance tools',
        tabs: [
          {
            id: 'instance',
            label: 'Instance',
            icon: 'fa-solid fa-circle-info',
            content: html`
              <div class="in instance-engine-topology-only studio-form-hint" hidden>
                The topology review keeps the identity and the conf of this world as they are: edit them in the Instance
                Studio after the publication.
              </div>
              ${dynamicCol({ containerSelector: 'instance-engine-container', id: dcFields, type: 'search-inputs' })}
              <div class="fl instance-engine-identity">
                <div class="in fll ${dcFields}-col-a">
                  ${await Input.instance({
                    id: idCode,
                    label: html`Code`,
                    containerClass: 'inl',
                    type: 'text',
                  })}
                </div>
                <div class="in fll ${dcFields}-col-b">
                  ${await Input.instance({
                    id: idName,
                    label: html`Name`,
                    containerClass: 'inl',
                    type: 'text',
                  })}
                </div>
                <div class="in fll ${dcFields}-col-c">
                  ${await Input.instance({
                    id: idDescription,
                    label: html`Description`,
                    containerClass: 'inl',
                    type: 'text',
                  })}
                </div>
              </div>
              ${dynamicCol({ containerSelector: 'instance-engine-container', id: dcMetaFields, type: 'search-inputs' })}
              <div class="fl instance-engine-identity">
                <div class="in fll ${dcMetaFields}-col-a">
                  ${await Input.instance({
                    id: idTags,
                    label: html`Tags (comma separated)`,
                    containerClass: 'inl',
                    type: 'text',
                  })}
                </div>
                <div class="in fll ${dcMetaFields}-col-b">
                  ${await DropDown.instance({
                    id: idStatus,
                    label: html`Status`,
                    data: statusOptions.map((opt) => ({ ...opt })),
                    value: 'unlisted',
                    containerClass: 'inl',
                  })}
                </div>
                <div class="in fll ${dcMetaFields}-col-c">
                  <div class="inl">
                    <div class="in input-label">Creator</div>
                    <div class="in instance-engine-creator-display">
                      <span style="color:#888;font-size:12px;">—</span>
                    </div>
                  </div>
                </div>
              </div>
              <div class="in section-mp instance-engine-identity" style="margin-top: 5px;">
                <div class="in instance-engine-thumbnail-preview" style="margin-bottom: 5px;"></div>
                ${await BtnIcon.instance({
                  class: 'wfa btn-instance-engine-toggle-thumbnail',
                  label: html`<i class="fa-solid fa-caret-right instance-engine-thumbnail-caret"></i> Thumbnail`,
                })}
                <div class="in instance-engine-thumbnail-body hide">
                  ${await InputFile.instance(
                    {
                      id: idThumbnail,
                      multiple: false,
                      extensionsAccept: ['image/png', 'image/jpeg'],
                    },
                    {
                      change: (e) => {
                        const file = e.target.files[0];
                        if (file) {
                          InstanceEngineCyberia.thumbnailDirty = true;
                          const url = URL.createObjectURL(file);
                          const preview = s('.instance-engine-thumbnail-preview');
                          if (preview)
                            preview.innerHTML = html`<img
                              src="${url}"
                              class="in"
                              style="max-width:300px;height:auto;border:1px solid #555;margin:auto"
                            />`;
                        }
                      },
                      clear: () => {
                        InstanceEngineCyberia.thumbnailDirty = true;
                        InstanceEngineCyberia.currentThumbnailId = null;
                        const preview = s('.instance-engine-thumbnail-preview');
                        if (preview) preview.innerHTML = '';
                      },
                    },
                  )}
                </div>
              </div>
            `,
          },
          {
            id: 'maps',
            label: 'Maps',
            icon: 'fa-solid fa-map',
            content: html`
              <div class="in section-mp" style="margin-top: 10px;">
                ${await DropDown.instance({
                  id: idMapCodesDropdown,
                  label: html`Cyberia Map Codes`,
                  data: [],
                  type: 'checkbox',
                  containerClass: 'inl',
                  excludeSelected: true,
                  serviceProvider: async (q) => {
                    const result = await CyberiaMapService.searchCodes({ q });
                    if (result.status === 'success' && result.data?.codes) {
                      return result.data.codes.map((code) => ({
                        value: code,
                        display: code,
                        data: code,
                        onClick: () => {},
                      }));
                    }
                    return [];
                  },
                })}
                <div class="in" style="display:flex;gap:6px;flex-wrap:wrap;align-items:center;margin-top:8px;">
                  ${await BtnIcon.instance({
                    class: 'btn-instance-engine-foundation-maps',
                    label: html`<i class="fa-solid fa-landmark"></i> Add the Foundation maps`,
                  })}
                  <select class="instance-engine-saga" aria-label="Saga"></select>
                  ${await BtnIcon.instance({
                    class: 'btn-instance-engine-saga-maps',
                    label: html`<i class="fa-solid fa-book-open"></i> Add the maps of the saga`,
                  })}
                </div>
                <div class="in instance-engine-map-import" aria-live="polite"></div>
              </div>
              <div class="in section-mp" style="margin-top: 10px;">
                <div class="in input-label" style="font-size:14px;margin-bottom:5px;">Portals</div>
                ${dynamicCol({ containerSelector: 'instance-engine-container', id: dcPortalSource, type: 'search-inputs' })}
                <div class="fl">
                  <div class="in fll ${dcPortalSource}-col-a">
                    ${await Input.instance({
                      id: idSourceMapCode,
                      label: html`Source Map Code`,
                      containerClass: 'inl',
                      type: 'text',
                    })}
                  </div>
                  <div class="in fll ${dcPortalSource}-col-b">
                    ${await Input.instance({
                      id: idSourceCellX,
                      label: html`Source Cell X`,
                      containerClass: 'inl',
                      type: 'number',
                      min: 0,
                      value: 0,
                    })}
                  </div>
                  <div class="in fll ${dcPortalSource}-col-c">
                    ${await Input.instance({
                      id: idSourceCellY,
                      label: html`Source Cell Y`,
                      containerClass: 'inl',
                      type: 'number',
                      min: 0,
                      value: 0,
                    })}
                  </div>
                </div>
                ${dynamicCol({ containerSelector: 'instance-engine-container', id: dcPortalTarget, type: 'search-inputs' })}
                <div class="fl">
                  <div class="in fll ${dcPortalTarget}-col-a">
                    ${await Input.instance({
                      id: idTargetMapCode,
                      label: html`Target Map Code`,
                      containerClass: 'inl',
                      type: 'text',
                    })}
                  </div>
                  <div class="in fll ${dcPortalTarget}-col-b">
                    ${await Input.instance({
                      id: idTargetCellX,
                      label: html`Target Cell X`,
                      containerClass: 'inl',
                      type: 'number',
                      min: 0,
                      value: 0,
                    })}
                  </div>
                  <div class="in fll ${dcPortalTarget}-col-c">
                    ${await Input.instance({
                      id: idTargetCellY,
                      label: html`Target Cell Y`,
                      containerClass: 'inl',
                      type: 'number',
                      min: 0,
                      value: 0,
                    })}
                  </div>
                </div>
                <div class="in" style="display:flex;gap:5px;flex-wrap:wrap;">
                  ${await BtnIcon.instance({
                    class: 'wfa btn-instance-engine-add-portal',
                    label: html`<i class="fa-solid fa-plus"></i> Add Portal`,
                  })}
                  ${await BtnIcon.instance({
                    class: 'wfa btn-instance-engine-portal-connect',
                    label: html`<i class="fa-solid fa-circle-nodes"></i> Portal Connector`,
                  })}
                </div>
                <div class="in" style="margin-top: 10px;">
                  ${await BtnIcon.instance({
                    class: 'wfa btn-instance-engine-toggle-portal-filter',
                    label: html`<i class="fa-solid fa-caret-right instance-engine-portal-filter-caret"></i> Filters`,
                  })}
                  <div class="in instance-engine-portal-filter-body hide">
                    ${dynamicCol({ containerSelector: 'instance-engine-container', id: dcPortalFilter, type: 'a-50-b-50' })}
                    <div class="fl">
                      <div class="in fll ${dcPortalFilter}-col-a">
                        ${await Input.instance({
                          id: idFilterSource,
                          label: html`Source Map Code`,
                          containerClass: 'inl',
                          type: 'text',
                          placeholder: true,
                        })}
                      </div>
                      <div class="in fll ${dcPortalFilter}-col-b">
                        ${await Input.instance({
                          id: idFilterTarget,
                          label: html`Target Map Code`,
                          containerClass: 'inl',
                          type: 'text',
                          placeholder: true,
                        })}
                      </div>
                    </div>
                    <div class="in" style="margin-top:5px;">
                      ${await BtnIcon.instance({
                        class: 'wfa btn-instance-engine-clear-portal-filter',
                        label: html`<i class="fa-solid fa-broom"></i> Clear Filters`,
                      })}
                    </div>
                  </div>
                </div>
                <div class="in ${portalListId}" style="margin-top: 10px; max-height: 200px; overflow-y: auto;"></div>
                <div class="in instance-engine-topology" style="margin-top: 10px; font-size: 13px;" aria-live="polite"></div>
              </div>
            `,
          },
          {
            id: 'layout',
            label: 'Layout',
            icon: 'fa-solid fa-circle-nodes',
            content: html`<div class="in section-mp" style="margin-top: 10px;">
              <div class="in" style="font-size:12px;color:#888;margin-bottom:6px;">
                Where each map sits on the instance map players open. A cell is view data only: it moves no portal,
                no portal cell and no entity. Save keeps it.
              </div>
              ${canMutate
                ? await BtnIcon.instance({
                    class: 'wfa btn-instance-engine-arrange',
                    label: html`<i class="fa-solid fa-table-cells"></i> Arrange on the default cells`,
                  })
                : ''}
              <div class="in instance-engine-layout" style="margin-top: 6px;">
                ${GraphLayoutCyberia.render({ id: 'instance-engine-layout-graph', label: 'Instance map layout' })}
              </div>
              <div class="in input-label" style="font-size:14px;margin:10px 0 5px;">World preview</div>
              <div class="in" style="font-size:12px;color:#888;margin-bottom:6px;">
                The picture of each map on its saved cell. The universe and the world list show it, unless a
                thumbnail is set. A save draws it again.
              </div>
              <div class="in instance-engine-world-preview" style="font-size:12px;color:#888;"></div>
            </div>`,
          },
          {
            id: 'world',
            label: 'World',
            icon: 'fa-solid fa-earth-americas',
            content: html`
              <div class="in section-mp" style="margin-top: 10px;">
                <div class="in input-label" style="font-size:14px;margin-bottom:5px;">Player Spawn &amp; World</div>
                <div class="in" style="font-size:12px;color:#888;margin-bottom:6px;">
                  Fixed spawn places every new player at the cell below. Enable Random (or leave the map code blank) to
                  spawn at a random walkable cell on a random map.
                </div>
                ${dynamicCol({ containerSelector: 'instance-engine-container', id: dcSpawn, type: 'search-inputs' })}
                <div class="fl">
                  <div class="in fll ${dcSpawn}-col-a">
                    ${await Input.instance({
                      id: idSpawnMapCode,
                      label: html`Spawn Map Code`,
                      containerClass: 'inl',
                      type: 'text',
                    })}
                  </div>
                  <div class="in fll ${dcSpawn}-col-b">
                    ${await Input.instance({
                      id: idSpawnCellX,
                      label: html`Spawn Cell X`,
                      containerClass: 'inl',
                      type: 'number',
                      min: 0,
                      value: 0,
                    })}
                  </div>
                  <div class="in fll ${dcSpawn}-col-c">
                    ${await Input.instance({
                      id: idSpawnCellY,
                      label: html`Spawn Cell Y`,
                      containerClass: 'inl',
                      type: 'number',
                      min: 0,
                      value: 0,
                    })}
                  </div>
                </div>
                <div class="in" style="margin-top:6px;">
                  <label style="font-size:13px;cursor:pointer;display:inline-flex;align-items:center;gap:6px;">
                    <input class="${idSpawnRandom}" type="checkbox" style="cursor:pointer;" /> Random spawn (ignore the
                    fixed cell)
                  </label>
                </div>
                <div class="in instance-engine-topology-only studio-form-hint" style="margin-top:10px;" hidden>
                  The topology review keeps the AOI radius and the economy of this world as they are.
                </div>
                <div class="in instance-engine-conf-fields" style="margin-top:10px;">
                  ${await Input.instance({
                    id: idAoiRadius,
                    label: html`AOI Radius (cells)`,
                    containerClass: 'inl',
                    type: 'number',
                    min: 1,
                  })}
                </div>
                <div class="in instance-engine-conf-fields" style="margin-top:10px;">
                  <label class="in" style="font-size:13px;"
                    >Economy: the wallet, fees and item policies this world runs
                    <select class="wfa ${idEconomy}" ${canMutate ? '' : 'disabled'}></select>
                  </label>
                  <div class="in" style="font-size:12px;color:#888;">
                    The worlds of one universe share one wallet: the server refuses an economy with another currency
                    or maximum.
                  </div>
                  ${await BtnIcon.instance({
                    class: 'wfa btn-instance-engine-open-economy',
                    label: html`<i class="fa-solid fa-coins"></i> Open in the economy editor`,
                  })}
                </div>
              </div>
            `,
          },
          ...(canMutate
            ? [
                {
                  id: 'runtime',
                  label: 'Runtime',
                  icon: 'fa-solid fa-server',
                  content: html`<div
                      class="in section-mp instance-engine-runtime-population"
                      style="margin-top: 10px;"
                      hidden
                    >
                      <div class="in" style="color:#888;font-size:12px;margin-bottom:6px;">
                        Opened from the Procedural Engine: the stored instance changes at the publication, which reloads
                        every world it changes. The Defaults step of the population sets the entity-type defaults this
                        instance references.
                      </div>
                      <div class="in" style="display:flex;gap:5px;flex-wrap:wrap;">
                        ${await BtnIcon.instance({
                          class: 'btn-instance-engine-population-defaults',
                          label: html`<i class="fa-solid fa-table-list"></i> Open the Defaults step`,
                        })}
                        ${await BtnIcon.instance({
                          class: 'btn-instance-engine-population-publish',
                          label: html`<i class="fa-solid fa-cloud-arrow-up"></i> Open the Publish step`,
                        })}
                      </div>
                    </div>
                    <div class="in section-mp instance-engine-runtime-standalone" style="margin-top: 10px;">
                      <div class="in" style="color:#888;font-size:12px;margin-bottom:6px;">
                        Points this instance's conf at every entity-type default the maps of the Maps tab actually place
                        — matched the way the runtime matches them, by live item ids — and at every skill their items
                        trigger. References whose document is gone, and skills nothing carries, are dropped. Saves the
                        instance first, so the maps it syncs against are the ones in the form.
                      </div>
                      ${await BtnIcon.instance({
                        class: 'wfa btn-instance-engine-sync-entities',
                        label: html`<i class="fa-solid fa-diagram-project"></i> Sync Entity Type Defaults`,
                      })}
                      <div class="in instance-engine-sync-entities-status" style="margin-top:5px;font-size:12px;"></div>
                    </div>
                    <div class="in section-mp instance-engine-runtime-standalone" style="margin-top: 10px;">
                      ${await BtnIcon.instance({
                        class: 'wfa btn-instance-engine-toggle-hot-reload',
                        label: html`<i class="fa-solid fa-caret-right instance-engine-hot-reload-caret"></i> Hot Reload`,
                      })}
                      <div class="in instance-engine-hot-reload-body hide">
                        <div class="in" style="color:#888;font-size:12px;margin:5px 0;">
                          Rebuilds the world of the live servers of this instance now, instead of waiting for their
                          polling interval. The server registry names the endpoints; a trigger reaches one replica of
                          each, and the other replicas follow with their reload loop.
                        </div>
                        <div class="in" style="display:flex;gap:5px;flex-wrap:wrap;margin-top:5px;">
                          ${await BtnIcon.instance({
                            class: 'wfa btn-instance-engine-hot-reload',
                            label: html`<i class="fa-solid fa-rotate"></i> Trigger Hot Reload`,
                          })}
                          ${await BtnIcon.instance({
                            class: 'wfa btn-instance-engine-hot-reload-incremental',
                            label: html`<i class="fa-solid fa-layer-group"></i> Incremental (assets only)`,
                          })}
                        </div>
                        <div class="in instance-engine-hot-reload-status" style="margin-top:5px;font-size:12px;"></div>
                      </div>
                    </div>`,
                },
              ]
            : []),
          {
            id: 'library',
            label: 'Library',
            icon: 'fa-solid fa-folder-open',
            content: html`${managementTableHtml}`,
          },
        ],
      })}
    </div>`;
  }
}

export { InstanceEngineCyberia };
