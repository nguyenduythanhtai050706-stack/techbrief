import { useState } from "react";
import { CircuitBoard, Cpu, Smartphone } from "lucide-react";
import { artworkTopic, safeHttpUrl } from "./article-content";
import type { PublicArticle } from "../../api/src/worker/snapshot-format.ts";

const icons = { AI: Cpu, Products: Smartphone, Technology: CircuitBoard };

export function ArticleImage({
  article,
  detail = false,
  lead = false,
}: {
  article: PublicArticle;
  detail?: boolean;
  lead?: boolean;
}) {
  const [failed, setFailed] = useState<string>();
  const url = safeHttpUrl(article.imageUrl);
  const topic = artworkTopic(article.categories);
  const Icon = icons[topic];

  if (!url || failed === url) {
    return (
      <div
        aria-hidden="true"
        className={detail ? "topic-art topic-detail" : "topic-art"}
        data-topic={topic}
      >
        <Icon strokeWidth={1.35} />
      </div>
    );
  }

  return (
    <img
      className={detail ? "reader-image" : undefined}
      src={url}
      alt=""
      loading={detail || lead ? "eager" : "lazy"}
      decoding="async"
      referrerPolicy="no-referrer"
      onError={() => setFailed(url)}
    />
  );
}
