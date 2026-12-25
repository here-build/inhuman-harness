import { runInAction } from "mobx";
import { describe, expect, it } from "vitest";

import {
  BrokenReferenceError,
  DocumentContainer,
  getModelByTag,
  hydrateModel,
  Model,
  model,
  ReadOnlyDocumentError,
  serializeModel,
  state,
} from "../index.js";

describe("@inhuman.tools/model", () => {
  describe("Model registration", () => {
    it("registers models by tag and allows idempotent re-registration of the same class", () => {
      @model("test:idempotent")
      class AlphaModel extends Model {
        @state accessor id!: string;
        @state accessor colA!: string;
      }

      const instance = new AlphaModel({ id: "id-1", colA: "val-a" });
      expect(instance.id).toBe("id-1");
      expect(instance.colA).toBe("val-a");
      expect(getModelByTag("test:idempotent")).toBe(AlphaModel);

      model("test:idempotent")(AlphaModel, {
        kind: "class",
        name: "AlphaModel",
        addInitializer: () => {},
        metadata: {},
      });

      expect(() => {
        @model("test:idempotent")
        class BetaModel extends Model {
          @state accessor id!: string;
        }
        new BetaModel();
      }).toThrowError(/Model tag "test:idempotent" is already registered/);
    });
  });

  describe("Two-Pass Graph Hydration (Polymorphic Trees, Cyclic & Sibling Refs)", () => {
    @model("test:graph:job")
    class TestJob extends Model {
      @state accessor name!: string;
      @state accessor completed = false;
      @state.childList accessor children: TestJob[] = [];
      @state.refList accessor after: TestJob[] = [];
      @state.ref accessor parentJob: TestJob | null = null;
    }

    @model("test:graph:agent-job")
    class TestAgentJob extends TestJob {
      @state accessor agentModel!: string;
    }

    it("round-trips polymorphic children and sibling dependency graphs without data loss", () => {
      // Build a diamond dependency job tree:
      // Job 0 (root)
      //   ├── Job 1 (AgentJob, after: [])
      //   ├── Job 2 (Job, after: [Job 1])
      //   └── Job 3 (AgentJob, after: [Job 1, Job 2])
      const root = new TestJob({ name: "root" });

      const j1 = new TestAgentJob({ name: "agent-1", agentModel: "gpt-4o" });
      const j2 = new TestJob({ name: "job-2" });
      const j3 = new TestAgentJob({ name: "agent-3", agentModel: "claude-3-5-sonnet" });

      j1.parentJob = root;
      j2.parentJob = root;
      j3.parentJob = root;

      j2.after.push(j1);
      j3.after.push(j1, j2);

      root.children.push(j1, j2, j3);

      const serialized = serializeModel(root);
      const hydrated = hydrateModel<TestJob>(serialized);

      expect(hydrated.name).toBe("root");
      expect(hydrated.children).toHaveLength(3);

      const [h1, h2, h3] = hydrated.children as [TestAgentJob, TestJob, TestAgentJob];

      // Polymorphic types preserved
      expect(h1).toBeInstanceOf(TestAgentJob);
      expect(h1.agentModel).toBe("gpt-4o");
      expect(h2).toBeInstanceOf(TestJob);
      expect(h3).toBeInstanceOf(TestAgentJob);
      expect(h3.agentModel).toBe("claude-3-5-sonnet");

      // Pass 2 reference linking resolved to exact sibling instances
      expect(h2.after).toHaveLength(1);
      expect(h2.after[0]).toBe(h1);

      expect(h3.after).toHaveLength(2);
      expect(h3.after[0]).toBe(h1);
      expect(h3.after[1]).toBe(h2);

      // Parent back-pointer preserved
      expect(h1.parentJob).toBe(hydrated);
      expect(h2.parentJob).toBe(hydrated);
      expect(h3.parentJob).toBe(hydrated);
    });

    it("throws BrokenReferenceError when ref or refList points to a missing UUID", () => {
      const brokenRefSnap = {
        uuid: "root-1",
        tag: "test:graph:job",
        columns: {},
        state: { name: "broken-root", completed: false },
        refs: { parentJob: "non-existent-uuid" },
        refLists: {},
        children: {},
        childLists: {},
      };

      expect(() => hydrateModel(brokenRefSnap)).toThrowError(BrokenReferenceError);
      expect(() => hydrateModel(brokenRefSnap)).toThrowError(/references missing node "non-existent-uuid"/);

      const brokenListSnap = {
        uuid: "root-2",
        tag: "test:graph:job",
        columns: {},
        state: { name: "broken-list", completed: false },
        refs: { parentJob: null },
        refLists: { after: ["missing-uuid-123"] },
        children: {},
        childLists: {},
      };

      expect(() => hydrateModel(brokenListSnap)).toThrowError(BrokenReferenceError);
      expect(() => hydrateModel(brokenListSnap)).toThrowError(/references missing node "missing-uuid-123"/);
    });
  });

  describe("DocumentContainer: Revisioning, Patch Emission & Replica Convergence", () => {
    @model("test:container:item")
    class ContainerItem extends Model {
      @state accessor text!: string;
      @state accessor priority = 0;
    }

    @model("test:container:root")
    class ContainerRoot extends Model {
      @state accessor sessionId!: string;
      @state accessor title!: string;
      @state accessor depth!: number;
      @state accessor parentSessionId: string | null = null;
      @state accessor metadataJson: string | null = null;

      @state.childList accessor items: ContainerItem[] = [];
      @state.record accessor tags: Record<string, string> = {};
      @state.list accessor flags: string[] = [];
      @state.ref accessor activeItem: ContainerItem | null = null;
      @state.child accessor featuredItem: ContainerItem | null = null;
      @state.childRecord accessor namedItems: Record<string, ContainerItem> = {};

      @state.action
      batchAdd(item: ContainerItem, flag: string, tagKey: string, tagVal: string): void {
        this.items.push(item);
        this.flags.push(flag);
        this.tags[tagKey] = tagVal;
        this.activeItem = item;
      }
    }

    it("enforces a read-only boundary pre-mutation: local writes throw ReadOnlyDocumentError without mutating, while remote deltas still apply", () => {
      const item0 = new ContainerItem({ text: "Initial Item", priority: 1 });
      const root = new ContainerRoot({
        sessionId: "ro-sess",
        title: "Initial",
        depth: 0,
        parentSessionId: null,
        metadataJson: null,
        items: [item0],
        flags: ["init-flag"],
        tags: { env: "prod" },
        namedItems: { primary: new ContainerItem({ text: "Named", priority: 2 }) },
      });
      const source = new DocumentContainer(root);
      source.setMeta("ui", "theme", "dark");
      const replica = DocumentContainer.fromSnapshot<ContainerRoot>(source.toSnapshot());
      replica.readOnly = true;

      let batches = 0;
      replica.onPatch(() => {
        batches++;
      });
      const revisionBefore = replica.revision;

      // 1. transact(...) throws ReadOnlyDocumentError
      expect(() =>
        replica.transact(() => {
          replica.root.title = "local";
        }),
      ).toThrowError(ReadOnlyDocumentError);
      expect(replica.root.title).toBe("Initial");

      // 2. @column bare assignment throws before mutation
      expect(() => {
        runInAction(() => {
          replica.root.title = "local edit";
        });
      }).toThrowError(ReadOnlyDocumentError);
      expect(replica.root.title).toBe("Initial");

      // 3. @state scalar assignment on a registered child throws before mutation
      expect(() => {
        runInAction(() => {
          replica.root.items[0].text = "tampered";
        });
      }).toThrowError(ReadOnlyDocumentError);
      expect(replica.root.items[0].text).toBe("Initial Item");

      // 4. @state.list and @state.childList in-place push/splice & property reassign throw before mutation
      expect(() => {
        replica.root.flags.push("hack");
      }).toThrowError(ReadOnlyDocumentError);
      expect(replica.root.flags).toEqual(["init-flag"]);

      expect(() => {
        replica.root.items.push(new ContainerItem({ text: "Intruder", priority: 99 }));
      }).toThrowError(ReadOnlyDocumentError);
      expect(replica.root.items).toHaveLength(1);

      expect(() => {
        replica.root.flags = ["replaced"];
      }).toThrowError(ReadOnlyDocumentError);
      expect(replica.root.flags).toEqual(["init-flag"]);

      // 5. @state.record & @state.childRecord assign/delete throw before mutation
      expect(() => {
        replica.root.tags.env = "staging";
      }).toThrowError(ReadOnlyDocumentError);
      expect(replica.root.tags.env).toBe("prod");

      expect(() => {
        delete replica.root.tags.env;
      }).toThrowError(ReadOnlyDocumentError);
      expect(replica.root.tags.env).toBe("prod");

      expect(() => {
        replica.root.namedItems.extra = new ContainerItem({ text: "Extra", priority: 3 });
      }).toThrowError(ReadOnlyDocumentError);
      expect(replica.root.namedItems.extra).toBeUndefined();

      expect(() => {
        delete replica.root.namedItems.primary;
      }).toThrowError(ReadOnlyDocumentError);
      expect(replica.root.namedItems.primary?.text).toBe("Named");

      // 6. @state.child & @state.ref assign throw before mutation
      expect(() => {
        replica.root.featuredItem = new ContainerItem({ text: "Featured", priority: 5 });
      }).toThrowError(ReadOnlyDocumentError);
      expect(replica.root.featuredItem).toBeNull();

      expect(() => {
        replica.root.activeItem = replica.root.items[0];
      }).toThrowError(ReadOnlyDocumentError);
      expect(replica.root.activeItem).toBeNull();

      // 7. @state.action throws before mutation
      expect(() => {
        replica.root.batchAdd(new ContainerItem({ text: "X", priority: 0 }), "f2", "k", "v");
      }).toThrowError(ReadOnlyDocumentError);
      expect(replica.root.items).toHaveLength(1);
      expect(replica.root.flags).toEqual(["init-flag"]);
      expect(replica.root.tags.k).toBeUndefined();

      // 8. Metadata map writes (getMetaMap().set / setMeta / deleteMeta / clear) throw before mutation
      expect(() => {
        replica.getMetaMap("ui").set("theme", "light");
      }).toThrowError(ReadOnlyDocumentError);
      expect(replica.getMeta("ui", "theme")).toBe("dark");

      expect(() => {
        replica.setMeta("ui", "theme", "light");
      }).toThrowError(ReadOnlyDocumentError);
      expect(() => {
        replica.deleteMeta("ui", "theme");
      }).toThrowError(ReadOnlyDocumentError);
      expect(() => {
        replica.getMetaMap("ui").clear();
      }).toThrowError(ReadOnlyDocumentError);
      expect(replica.getMeta("ui", "theme")).toBe("dark");

      expect(batches).toBe(0);
      expect(replica.revision).toBe(revisionBefore);

      // Remote deltas and snapshots still apply through the read-only boundary.
      source.transact(() => {
        root.title = "Remote";
        root.tags.remoteKey = "yes";
        root.flags.push("remote-flag");
      });
      replica.applyNodeRows({
        rootId: source.root.uuid,
        revision: source.revision,
        upserts: source.toNodeRows(),
        reset: true,
      });
      expect(replica.root.title).toBe("Remote");
      expect(replica.root.tags.remoteKey).toBe("yes");
      expect(replica.root.flags).toEqual(["init-flag", "remote-flag"]);

      source.setMeta("ui", "theme", "solarized");
      replica.hydrateFromSnapshot(source.toSnapshot());
      expect(replica.getMeta("ui", "theme")).toBe("solarized");
    });

    it("batches patches and increments revision when mutations occur inside transact or @state.action", () => {
      const root = new ContainerRoot({
        sessionId: "root-sess",
        title: "Container Test",
        depth: 0,
        parentSessionId: null,
        metadataJson: null,
      });

      const primary = new DocumentContainer(root);
      expect(root.document).toBe(primary);
      expect(root.container?.container).toBe(primary);
      expect(primary.awareness.doc).toBe(primary);
      const emittedBatches: Array<{ revision: number; patchesCount: number }> = [];

      primary.onPatch((batch) => {
        emittedBatches.push({ revision: batch.revision, patchesCount: batch.patches.length });
      });

      expect(primary.revision).toBe(0);

      // Perform batch mutation via @state.action
      const item1 = new ContainerItem({ text: "Item 1", priority: 1 });
      root.batchAdd(item1, "flag-1", "env", "production");

      expect(primary.revision).toBe(1);
      expect(emittedBatches).toHaveLength(1);
      expect(emittedBatches[0].revision).toBe(1);
      // Items added: item pushed, flag pushed, tag set, activeItem set
      expect(emittedBatches[0].patchesCount).toBeGreaterThanOrEqual(4);
    });

    it("converges a replica DocumentContainer to an identical graph and computed state", () => {
      const primaryRoot = new ContainerRoot({
        sessionId: "sess-p",
        title: "Primary Session",
        depth: 1,
        parentSessionId: null,
        metadataJson: null,
      });
      const primary = new DocumentContainer(primaryRoot);

      // Snapshot to create identical initial replica
      const snapshot = primary.toSnapshot();
      const replica = DocumentContainer.fromSnapshot<ContainerRoot>(snapshot);

      expect(replica.root.sessionId).toBe("sess-p");
      expect(replica.root.title).toBe("Primary Session");
      expect(replica.revision).toBe(0);

      // Listen for patches on primary and apply them to replica
      primary.onPatch((batch) => {
        replica.applyPatchBatch(batch);
      });

      // 1. Column modification
      runInAction(() => {
        primaryRoot.title = "Updated Title";
      });

      expect(replica.root.title).toBe("Updated Title");
      expect(replica.revision).toBe(primary.revision);

      // 2. Child item addition and ref linking via @state.action
      const itemA = new ContainerItem({ text: "Alpha", priority: 10 });
      primaryRoot.batchAdd(itemA, "urgent", "category", "database");

      expect(replica.root.items).toHaveLength(1);
      expect(replica.root.items[0].text).toBe("Alpha");
      expect(replica.root.items[0].priority).toBe(10);
      expect(replica.root.flags).toEqual(["urgent"]);
      expect(replica.root.tags.category).toBe("database");
      expect(replica.root.activeItem).toBe(replica.root.items[0]);
      expect(replica.revision).toBe(primary.revision);

      // 3. Modifying the child item directly
      runInAction(() => {
        itemA.priority = 20;
      });

      expect(replica.root.items[0].priority).toBe(20);

      // 4. Record deletion
      runInAction(() => {
        delete primaryRoot.tags.category;
      });

      expect(replica.root.tags.category).toBeUndefined();

      // 5. Array splice removal
      runInAction(() => {
        primaryRoot.flags.splice(0, 1);
      });

      expect(replica.root.flags).toEqual([]);

      // Complete snapshot round-trip convergence check
      expect(replica.toSnapshot()).toEqual(primary.toSnapshot());
    });
  });
});
