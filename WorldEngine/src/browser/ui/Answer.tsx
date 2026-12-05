import Markdown from "react-markdown";
import gfm from "remark-gfm";
export default function Answer({ text }: { text: string }) {
  return (
    <div className="answer">
      <Markdown
        skipHtml
        remarkPlugins={[gfm]}
        components={{
          img: ({ alt }) => <span>{alt}</span>,
          a: ({ href, children }) =>
            href && /^https?:\/\//i.test(href) ? (
              <a href={href} target="_blank" rel="noopener noreferrer">
                {children}
              </a>
            ) : (
              <span title={href}>
                {children}
                {href && <code> {href}</code>}
              </span>
            ),
        }}
      >
        {text}
      </Markdown>
    </div>
  );
}
