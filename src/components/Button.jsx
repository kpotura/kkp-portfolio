export default function Button({ label, link, style = 'primary', new_tab = false }) {
  const newTab = new_tab ? { target: '_blank', rel: 'noopener noreferrer' } : {};
  return (
    <a className={`button ${style}`} href={link} {...newTab}>
      {label}
    </a>
  );
}
