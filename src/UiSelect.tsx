import type { ReactNode } from 'react'
import * as Select from '@radix-ui/react-select'
import { Check, ChevronDown, ChevronUp } from 'lucide-react'
import './ui-select.css'

export type SelectOption = { value: string; label: string; disabled?: boolean }

export function UiSelect({ value, onValueChange, options, ariaLabel, id, disabled = false,
  className = '', prefix, placeholder = 'Select an option', variant = 'field', name }: {
  value: string
  onValueChange: (value: string) => void
  options: SelectOption[]
  ariaLabel: string
  id?: string
  disabled?: boolean
  className?: string
  prefix?: ReactNode
  placeholder?: string
  variant?: 'field' | 'filter'
  name?: string
}) {
  // Radix reserves the empty string for clearing a selection. JSON encoding
  // gives even an explicit empty-value option a stable nonempty key.
  const selectedKey = options.some(option => option.value === value) ? JSON.stringify(value) : ''
  return <div className={`ui-select ${className}`.trim()} data-variant={variant}>
    <Select.Root value={selectedKey} disabled={disabled} onValueChange={key => {
      const option = options.find(item => JSON.stringify(item.value) === key)
      if (option) onValueChange(option.value)
    }}>
      <Select.Trigger id={id} aria-label={ariaLabel} data-value={value}
        className={`ui-select-trigger${variant === 'filter' ? ' filter action' : ''}${value ? ' has-value' : ''}`}>
        {prefix && <span className="ui-select-prefix" aria-hidden="true">{prefix}</span>}
        <Select.Value className="ui-select-value" placeholder={placeholder} />
        <Select.Icon className="ui-select-chevron"><ChevronDown size={15} aria-hidden="true" /></Select.Icon>
      </Select.Trigger>
      <Select.Portal>
        <Select.Content className="ui-select-content" position="popper" sideOffset={6} align="start">
          <Select.ScrollUpButton className="ui-select-scroll"><ChevronUp size={15} aria-hidden="true" /></Select.ScrollUpButton>
          <Select.Viewport className="ui-select-viewport">
            {options.map((option, index) => <Select.Item className="ui-select-item" key={`${option.value}:${index}`}
              value={JSON.stringify(option.value)} disabled={option.disabled} title={option.label}>
              <Select.ItemText>{option.label}</Select.ItemText>
              <Select.ItemIndicator className="ui-select-check"><Check size={15} aria-hidden="true" /></Select.ItemIndicator>
            </Select.Item>)}
          </Select.Viewport>
          <Select.ScrollDownButton className="ui-select-scroll"><ChevronDown size={15} aria-hidden="true" /></Select.ScrollDownButton>
        </Select.Content>
      </Select.Portal>
    </Select.Root>
    {name && <input type="hidden" name={name} value={value} disabled={disabled} />}
  </div>
}
