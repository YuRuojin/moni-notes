import * as Select from '@radix-ui/react-select';
import { Check, ChevronDown, ChevronUp } from 'lucide-react';
import './AnimatedSelect.css';

interface AnimatedSelectProps {
  options: { key: string; label: string }[];
  value: string;
  onChange: (value: string) => void;
  placeholder?: string;
  disabled?: boolean;
  className?: string;
  'aria-label'?: string;
  'aria-labelledby'?: string;
}

export function AnimatedSelect({ options, value, onChange, placeholder = '请选择', disabled, className, ...aria }: AnimatedSelectProps) {
  return (
    <Select.Root value={value} onValueChange={onChange} disabled={disabled}>
      <Select.Trigger className={`animated-select-trigger${className ? ` ${className}` : ''}`} data-slot="field" {...aria}>
        <Select.Value placeholder={placeholder} />
        <Select.Icon className="animated-select-arrow"><ChevronDown size={16} /></Select.Icon>
      </Select.Trigger>
      <Select.Portal>
        <Select.Content className="animated-select-content" data-slot="popover" position="popper" sideOffset={7} collisionPadding={12}>
          <Select.ScrollUpButton className="animated-select-scroll"><ChevronUp size={14} /></Select.ScrollUpButton>
          <Select.Viewport className="animated-select-viewport">
            {options.map((option) => (
              <Select.Item className="animated-select-option" value={option.key} key={option.key}>
                <Select.ItemText>{option.label}</Select.ItemText>
                <Select.ItemIndicator className="animated-select-indicator"><Check size={16} /></Select.ItemIndicator>
              </Select.Item>
            ))}
          </Select.Viewport>
          <Select.ScrollDownButton className="animated-select-scroll"><ChevronDown size={14} /></Select.ScrollDownButton>
        </Select.Content>
      </Select.Portal>
    </Select.Root>
  );
}
