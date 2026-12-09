export interface HeadingInfo {
  id: string;
  text: string;
  level: number;
  position: number;
}

export interface LinkInfo {
  kind: 'wiki' | 'markdown';
  target: string;
  label: string;
  position: number;
  section: string | null;
}

export interface DocumentAnalysis {
  headings: HeadingInfo[];
  links: LinkInfo[];
}
