import { useRef, useState } from "react";
import { ArrowLeft, Key, Plugs } from "@phosphor-icons/react";
import { Dialog } from "../Dialog";
import { APIError } from "../../lib/search";
import { randomKey } from "../../lib/key";
import {
  createConnector,
  type Connector,
  type ConnectorKind,
  type KindCatalog,
} from "../../lib/connectors";
import { SchemaFields, clearFields, collect, fieldId } from "./SchemaForm";
import { ErrorSummary, labelFor } from "./ErrorSummary";
import { useSubmit } from "./useSubmit";
import { ExpiryField, IntervalField, readExpiry } from "./fields";
import { formatInterval } from "../../lib/connectors";

export function CreateConnector({
  catalog,
  corpus,
  onClose,
  onCreated,
}: {
  catalog: KindCatalog;
  corpus: string;
  onClose: () => void;
  onCreated: (connector: Connector) => void;
}) {
  const [kind, setKind] = useState<ConnectorKind | null>(
    catalog.items.length === 1 && usable(catalog.items[0], catalog)
      ? catalog.items[0]
      : null,
  );
  return (
    <Dialog
      title="Add a connector"
      closeLabel="Close adding a connector"
      onClose={onClose}
    >
      {kind ? (
        <ConnectorForm
          key={kind.kind}
          kind={kind}
          catalog={catalog}
          corpus={corpus}
          onBack={catalog.items.length > 1 ? () => setKind(null) : undefined}
          onCreated={onCreated}
        />
      ) : (
        <KindPicker catalog={catalog} onPick={setKind} />
      )}
    </Dialog>
  );
}

const usable = (k: ConnectorKind, c: KindCatalog) =>
  k.credential !== "required" || c.credential_deposits === "available";

function KindPicker({
  catalog,
  onPick,
}: {
  catalog: KindCatalog;
  onPick: (kind: ConnectorKind) => void;
}) {
  return (
    <div className="add-content">
      <div className="modal-icon">
        <Plugs size={24} aria-hidden="true" />
      </div>
      <h2>Which source do you want to follow?</h2>
      <p className="muted">
        The connector collects the source at regular intervals into the demo space.
      </p>
      <ul className="kind-list">
        {catalog.items.map((k) => {
          const blocked = !usable(k, catalog);
          return (
            <li key={k.kind}>
              <button
                type="button"
                className="kind-option"
                disabled={blocked}
                aria-describedby={`kind-${k.kind}-about`}
                onClick={() => onPick(k)}
              >
                <span className="kind-title">{k.title}</span>
                <span className="kind-about" id={`kind-${k.kind}-about`}>
                  {k.description}
                  {k.credential === "required" &&
                    (blocked
                      ? " Unavailable: this type needs a credential, and adding credentials is disabled on this deployment."
                      : " Credential required.")}
                </span>
              </button>
            </li>
          );
        })}
      </ul>
    </div>
  );
}

const S3_IMAGE_PATTERNS = ["**/*.jpg", "**/*.jpeg", "**/*.png", "**/*.webp"];
const S3_IMAGE_MEDIA_TYPES = ["image/jpeg", "image/png", "image/webp"];

function ConnectorForm({
  kind,
  catalog,
  corpus,
  onBack,
  onCreated,
}: {
  kind: ConnectorKind;
  catalog: KindCatalog;
  corpus: string;
  onBack?: () => void;
  onCreated: (connector: Connector) => void;
}) {
  const deposits = catalog.credential_deposits === "available";
  const offersCredential =
    deposits && kind.credential !== "none" && !!kind.credential_schema;
  const [withCredential, setWithCredential] = useState(
    kind.credential === "required",
  );
  const [presetApplied, setPresetApplied] = useState(false);
  const formRef = useRef<HTMLFormElement>(null);
  const key = useRef(randomKey());
  const { busy, failure, summary, run } = useSubmit(
    catalog.min_interval_seconds,
  );
  const errors = failure?.fields || {};
  const credentialShown = offersCredential && withCredential;
  const isObjectStoragePrefix = kind.kind === "object_storage_prefix";
  function applyS3ImagesPreset() {
    const form = formRef.current;
    if (!form) return;
    const setList = (name: string, values: string[]) => {
      const el = form.elements.namedItem(name);
      if (el instanceof HTMLTextAreaElement || el instanceof HTMLInputElement)
        el.value = values.join("\n");
    };
    setList("config/object_patterns", S3_IMAGE_PATTERNS);
    setList("config/allowed_media_types", S3_IMAGE_MEDIA_TYPES);
    setPresetApplied(true);
  }
  return (
    <form
      ref={formRef}
      className="add-content connector-form"
      noValidate
      onSubmit={(event) =>
        run(
          event,
          (form, local) => {
            const config = collect(form, kind.config_schema, "config", local);
            const namespace = (
              form.elements.namedItem("source_namespace") as HTMLInputElement
            ).value.trim();
            const interval = Number(
              (
                form.elements.namedItem(
                  "schedule/interval_seconds",
                ) as HTMLInputElement
              ).value,
            );
            const body: Parameters<typeof createConnector>[0] = {
              idempotency_key: key.current,
              corpus_id: corpus,
              source_namespace: namespace,
              kind: kind.kind,
              config,
              schedule: { interval_seconds: interval },
            };
            if (credentialShown) {
              body.credential = {
                secret: collect(
                  form,
                  kind.credential_schema!,
                  "credential/secret",
                  local,
                ),
              };
              const expires = readExpiry(form, "credential/expires_at");
              if (expires) body.credential.expires_at = expires;
            }
            return async () => {
              try {
                onCreated(await createConnector(body));
              } catch (error) {
                if (
                  error instanceof APIError &&
                  error.code === "idempotency_conflict"
                )
                  key.current = randomKey();
                throw error;
              }
            };
          },
          {
            // Secrets never outlive the submit request, even when it fails.
            after: (form) => clearFields(form, "credential"),
          },
        )
      }
    >
      {onBack && (
        <button
          type="button"
          className="text-button back-button"
          onClick={onBack}
        >
          <ArrowLeft size={16} aria-hidden="true" /> Change type
        </button>
      )}
      <h2>{kind.title}</h2>
      {kind.description && <p className="muted">{kind.description}</p>}
      <ErrorSummary failure={failure} summary={summary} labels={labelFor} />
      <div className="schema-field">
        <label className="field-label" htmlFor={fieldId("source_namespace")}>
          Namespace
          <span className="required-mark" aria-hidden="true">
            {" "}
            *
          </span>
        </label>
        <input
          id={fieldId("source_namespace")}
          name="source_namespace"
          type="text"
          required
          maxLength={200}
          placeholder="flux-exemple"
          autoComplete="off"
          spellCheck={false}
          aria-invalid={errors.source_namespace ? true : undefined}
          aria-describedby={`${fieldId("source_namespace")}-help`}
        />
        <p className="schema-help" id={`${fieldId("source_namespace")}-help`}>
          Identifies this source’s items. Only one active connector per namespace; reuse it to replace a disabled connector.
        </p>
        {errors.source_namespace && (
          <p className="error-text">{errors.source_namespace}</p>
        )}
      </div>
      {isObjectStoragePrefix && (
        <div className="connector-preset">
          <span className="schema-help">Quick preset:</span>
          <button
            type="button"
            className="button"
            onClick={applyS3ImagesPreset}
          >
            S3 images
          </button>
          {presetApplied && (
            <span className="schema-help" role="status">
              Image patterns and MIME types filled in.
            </span>
          )}
        </div>
      )}
      <SchemaFields
        schema={kind.config_schema}
        name="config"
        errors={errors}
        legend="Configuration"
        describe={false}
      />
      <IntervalField
        name="schedule/interval_seconds"
        defaultValue={kind.default_interval_seconds}
        hint={`Default for this type: every ${formatInterval(kind.default_interval_seconds)}.`}
        min={catalog.min_interval_seconds}
        error={errors["schedule/interval_seconds"] || errors.schedule}
      />
      {kind.credential !== "none" && !deposits && (
        <p className="inline-note">
          <Key size={16} aria-hidden="true" /> Adding credentials is disabled on this deployment: this connector will be created without a credential.
        </p>
      )}
      {offersCredential && kind.credential === "optional" && (
        <label className="choice credential-toggle">
          <input
            type="checkbox"
            checked={withCredential}
            onChange={(event) => setWithCredential(event.target.checked)}
          />
          This source needs a credential
        </label>
      )}
      {credentialShown && (
        <div className="credential-block">
          <SchemaFields
            schema={kind.credential_schema!}
            name="credential/secret"
            errors={errors}
            secret
            legend="Credential"
          />
          <ExpiryField
            name="credential/expires_at"
            error={errors["credential/expires_at"]}
          />
          <p className="schema-help">
            <Key size={14} aria-hidden="true" /> Encrypted on receipt, never shown again: only its version and expiry remain visible.
          </p>
        </div>
      )}
      <div className="modal-actions">
        <button className="button primary" disabled={busy}>
          {busy ? "Creating…" : "Create the connector"}
        </button>
      </div>
    </form>
  );
}
