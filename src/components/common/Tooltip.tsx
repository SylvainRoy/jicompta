import { useState, useRef } from 'react';

interface TooltipProps {
  content: string;
  children: React.ReactNode;
  delayMs?: number;
}

export default function Tooltip({ content, children, delayMs = 500 }: TooltipProps) {
  const [isVisible, setIsVisible] = useState(false);
  const timeoutRef = useRef<ReturnType<typeof setTimeout> | null>(null);

  const handleMouseEnter = () => {
    timeoutRef.current = setTimeout(() => {
      setIsVisible(true);
    }, delayMs);
  };

  const handleMouseLeave = () => {
    if (timeoutRef.current) {
      clearTimeout(timeoutRef.current);
    }
    setIsVisible(false);
  };

  if (!content) return <>{children}</>;

  return (
    <div
      className="relative inline-flex items-center"
      onMouseEnter={handleMouseEnter}
      onMouseLeave={handleMouseLeave}
    >
      {children}
      {isVisible && (
        <div className="absolute bottom-full left-1/2 -translate-x-1/2 mb-2 z-50 pointer-events-none">
          <div className="bg-gray-900 text-white text-xs rounded py-1.5 px-2.5 shadow-lg font-normal whitespace-pre-wrap max-w-xs text-center">
            {content}
          </div>
          <div className="w-2 h-2 -mt-1 bg-gray-900 rotate-45 mx-auto"></div>
        </div>
      )}
    </div>
  );
}
