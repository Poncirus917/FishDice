// E:\coc-tool\fish-dice\app\(single)\layout.tsx
export default function SingleLayout({ children }: { children: React.ReactNode }) {
  return (
    <div className="single-player-container">
      {/* 单机版自带浅色配色，不跟随联机版的亮/暗主题，保证与原有外观一致 */}
      <script
        dangerouslySetInnerHTML={{
          __html: `try{document.documentElement.removeAttribute('data-theme');document.documentElement.style.colorScheme='';}catch(e){}`,
        }}
      />
      {children}
    </div>
  );
}
