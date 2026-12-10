import * as TooltipPrimitive from '@radix-ui/react-tooltip';
import type { ReactElement, ReactNode } from 'react';
import './AppTooltip.css';

type Placement = 'top' | 'top-start' | 'top-end' | 'bottom' | 'bottom-start' | 'bottom-end' | 'left' | 'left-start' | 'left-end' | 'right' | 'right-start' | 'right-end';

interface AppTooltipProps {
  title: ReactNode;
  placement?: Placement;
  children: ReactElement;
}

export function AppTooltip({ title, placement = 'top', children }: AppTooltipProps) {
  const [side, align = 'center'] = placement.split('-') as [TooltipPrimitive.TooltipContentProps['side'], TooltipPrimitive.TooltipContentProps['align'] | undefined];
  return (
    <TooltipPrimitive.Provider delayDuration={320} skipDelayDuration={120}>
      <TooltipPrimitive.Root>
        <TooltipPrimitive.Trigger asChild>{children}</TooltipPrimitive.Trigger>
        <TooltipPrimitive.Portal>
          <TooltipPrimitive.Content
            className="app-tooltip"
            data-slot="tooltip"
            side={side}
            align={align}
            sideOffset={8}
            collisionPadding={10}
            sticky="partial"
            avoidCollisions
          >
            {title}
            <TooltipPrimitive.Arrow className="app-tooltip-arrow" width={10} height={6} />
          </TooltipPrimitive.Content>
        </TooltipPrimitive.Portal>
      </TooltipPrimitive.Root>
    </TooltipPrimitive.Provider>
  );
}
