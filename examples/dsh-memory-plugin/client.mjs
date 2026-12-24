// DSH loads this entry in the browser. Use the current turn's stored attachments.
window.__ModuleLoader__.load({
  id: "@openviking/dsh-memory-plugin",
  factory: require => {
    const { createElement } = require("react");

    function missingImages(nodes, keys, selected) {
      const images = new Map();
      for (const attachment of selected) images.set(attachment.attachmentId, { type: "image", attachment });
      for (const key of keys) {
        const node = nodes.get(key);
        if (node?.kind === "context") {
          const { source, content } = node.data;
          if (source?.kind !== "plugin:openviking-memory" || source.form !== "recall") continue;
          for (const part of content) {
            if (part.type === "image") images.set(part.attachment.attachmentId, part);
          }
        } else if (images.size && node?.kind === "assistant-step") {
          // DSH's inline attachment paths end in the attachment's SHA-256 digest.
          for (const block of node.data.blocks) {
            if (block.kind !== "text") continue;
            for (const [, digest] of block.text.matchAll(/!\[[^\]]*\]\(<?[^)\n]*[/\\]([a-f0-9]{64})>?\)/g)) {
              images.delete("sha256:" + digest);
            }
          }
        }
      }
      return [...images.values()];
    }

    function apply(ctx) {
      ctx.effect(() => ctx.locale.register("openviking", {
        en: { images: "Images from OpenViking", unavailable: "The selected images could not be loaded." },
        zh: { images: "OpenViking 找回的图片", unavailable: "选中的图片暂时无法加载。" },
      }));
      ctx.slots.inject("conversation.chat.markdown.fence", () => ctx.slots.register({
        name: "conversation.chat.markdown.fence", key: "ov-images", id: "openviking-image-marker",
      }, () => null));
      ctx.slots.inject("conversation.chat.turnTail", () => ctx.slots.register({
        name: "conversation.chat.turnTail", id: "openviking-recall-images", locale: "openviking",
      }, function RecallImages({ turn, sessionId, useProjection, useChat, renderFactorySlot, t }) {
        const nodes = useChat(chat => chat.nodes);
        const keys = useChat(chat => chat.locations.getTurn(turn.turn));
        const selected = useProjection?.("openvikingImages")?.[turn.turn];
        if (selected?.length === 0) return createElement("small", null, t("unavailable"));
        const images = missingImages(nodes, keys, selected ?? []);
        if (!images.length) return null;
        const gallery = renderFactorySlot("conversation.images.content", {
          images, align: "start",
          loadImage: ref => ctx.uiConversation.imageUrl(sessionId, ref),
        });
        return createElement("section", null, createElement("small", null, t("images")), gallery);
      }));
    }
    return { inject: ["slots", "uiConversation", "locale"], apply };
  },
  meta: () => ({}),
});
