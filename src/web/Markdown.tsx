import Markdown from 'react-markdown';
import remarkGfm from 'remark-gfm';

// Markdown, such as an agent's reply or a doc. Raw HTML in it is not rendered,
// and links open outside the app so the window never navigates away.
export function Reply({ text }: { text: string }) {
  return (
    <Markdown
      remarkPlugins={[remarkGfm]}
      components={{
        a: ({ href, children }) => (
          <a href={href} target="_blank" rel="noreferrer">
            {children}
          </a>
        ),
      }}
    >
      {text}
    </Markdown>
  );
}
